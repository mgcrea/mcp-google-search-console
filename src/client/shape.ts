// The context-window layer.
//
// Search analytics rows come back as `{keys: ["foo", "https://x/"], clicks,
// impressions, ctr, position}`: the dimension values are positional, in the
// order the request listed them, and ctr/position carry fifteen significant
// digits. A model reading `keys[1]` has to remember which dimension was
// second, and gets it wrong. So rows are reshaped into named fields and the
// ratios rounded.
//
// URL Inspection answers with four nested results, enum values that restate
// their own type (`CRAWLING_USER_AGENT_UNSPECIFIED`), every referring URL, and
// a deprecated mobile-usability block. It is flattened to the fields a "why
// is this not indexed" question needs.

export type Rec = Record<string, unknown>;

export const isRecord = (value: unknown): value is Rec =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const rec = (value: unknown): Rec => (isRecord(value) ? value : {});
const arr = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const str = (value: unknown): string | undefined =>
  typeof value === "string" && value !== "" ? value : undefined;

/** Google serializes int64 as a string ("12"); accept both. */
export const num = (value: unknown): number | undefined => {
  if (typeof value === "number") return value;
  if (typeof value === "string" && value !== "" && Number.isFinite(Number(value))) {
    return Number(value);
  }
  return undefined;
};

/** Drop undefined values, so a summary never carries `"x": null` noise. */
export const compact = <T extends Rec>(obj: T): Partial<T> =>
  Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined)) as Partial<T>;

export const round = (value: number, places: number): number => {
  const f = 10 ** places;
  return Math.round(value * f) / f;
};

// ---- search analytics ------------------------------------------------------

export type Metrics = { clicks: number; impressions: number; ctr: number; position?: number };

export type AnalyticsRow = Rec & Metrics;

/** One row with its keys named after the requested dimensions. */
export const shapeRow = (row: unknown, dimensions: string[]): AnalyticsRow => {
  const r = rec(row);
  const keys = arr(r.keys);
  const named: Rec = {};
  dimensions.forEach((dim, i) => {
    named[dim] = keys[i];
  });
  const position = num(r.position);
  return {
    ...named,
    clicks: num(r.clicks) ?? 0,
    impressions: num(r.impressions) ?? 0,
    ctr: round(num(r.ctr) ?? 0, 4),
    // Absent for discover and googleNews, which have no ranking position.
    ...(position !== undefined ? { position: round(position, 1) } : {}),
  };
};

/**
 * Totals of the rows given — NOT the property's totals. Search Console drops
 * anonymized queries from query-grouped rows and caps the row count, so these
 * undercount the property whenever the rows are grouped or truncated. Position
 * is impression-weighted, the way Search Console averages it.
 */
export const totalsOf = (
  rows: { clicks: number; impressions: number; position?: number }[],
): Metrics => {
  let clicks = 0;
  let impressions = 0;
  let weighted = 0;
  let positioned = 0;
  for (const row of rows) {
    clicks += row.clicks;
    impressions += row.impressions;
    if (row.position !== undefined) {
      weighted += row.position * row.impressions;
      positioned += row.impressions;
    }
  }
  return {
    clicks,
    impressions,
    ctr: impressions > 0 ? round(clicks / impressions, 4) : 0,
    ...(positioned > 0 ? { position: round(weighted / positioned, 1) } : {}),
  };
};

// ---- URL inspection --------------------------------------------------------

/** `CRAWLING_USER_AGENT_UNSPECIFIED`, `VERDICT_UNSPECIFIED`: noise, not information. */
const enumValue = (value: unknown): string | undefined => {
  const s = str(value);
  return s && !s.endsWith("_UNSPECIFIED") ? s : undefined;
};

export const REFERRING_URLS_CAP = 10;

const summarizeIssues = (issues: unknown[]): { errors: number; warnings: number } => {
  let errors = 0;
  let warnings = 0;
  for (const issue of issues) {
    const severity = rec(issue).severity;
    if (severity === "ERROR") errors += 1;
    else if (severity === "WARNING") warnings += 1;
  }
  return { errors, warnings };
};

/** Detected rich result types with item and issue counts, plus a few distinct messages. */
export const summarizeRichResults = (value: unknown): Rec | undefined => {
  if (!isRecord(value)) return undefined;
  const messages = new Set<string>();
  const types = arr(value.detectedItems).map((detected) => {
    const d = rec(detected);
    const items = arr(d.items);
    const issues = items.flatMap((item) => arr(rec(item).issues));
    for (const issue of issues) {
      const m = str(rec(issue).issueMessage);
      if (m) messages.add(`${rec(issue).severity === "ERROR" ? "error" : "warning"}: ${m}`);
    }
    return {
      type: str(d.richResultType) ?? "unknown",
      items: items.length,
      ...summarizeIssues(issues),
    };
  });
  return compact({
    verdict: enumValue(value.verdict),
    types,
    ...(messages.size > 0 ? { issues: [...messages].slice(0, 5) } : {}),
  });
};

const summarizeAmp = (value: unknown): Rec | undefined => {
  if (!isRecord(value)) return undefined;
  const issues = arr(value.issues);
  return compact({
    verdict: enumValue(value.verdict),
    amp_url: str(value.ampUrl),
    indexing_state: enumValue(value.indexingState),
    page_fetch_state: enumValue(value.pageFetchState),
    ...summarizeIssues(issues),
    issues:
      issues.length > 0
        ? issues
            .map((i) => str(rec(i).issueMessage))
            .filter(Boolean)
            .slice(0, 5)
        : undefined,
  });
};

/**
 * One inspection, flattened. `canonical_mismatch` is the field most "why is
 * this not ranking" questions come down to: the page declared one canonical
 * and Google chose another, so the inspected URL's signals go elsewhere.
 * The deprecated `mobileUsabilityResult` is dropped.
 */
export const shapeInspection = (body: unknown, inspectedUrl: string): Rec => {
  const result = rec(rec(body).inspectionResult);
  const index = rec(result.indexStatusResult);
  const google = str(index.googleCanonical);
  const user = str(index.userCanonical);
  const referring = arr(index.referringUrls).filter((u): u is string => typeof u === "string");
  return compact({
    url: inspectedUrl,
    verdict: enumValue(index.verdict),
    coverage_state: str(index.coverageState),
    indexing_state: enumValue(index.indexingState),
    robots_txt_state: enumValue(index.robotsTxtState),
    page_fetch_state: enumValue(index.pageFetchState),
    last_crawl_time: str(index.lastCrawlTime),
    crawled_as: enumValue(index.crawledAs),
    google_canonical: google,
    user_canonical: user,
    canonical_mismatch: Boolean(google && user && google !== user),
    // Google picked a canonical, the page declared none, and it is not this URL.
    ...(google && !user && google !== inspectedUrl
      ? { canonical_note: "No canonical declared; Google chose a different URL as canonical." }
      : {}),
    sitemaps: arr(index.sitemap).length > 0 ? arr(index.sitemap) : undefined,
    referring_urls: referring.length > 0 ? referring.slice(0, REFERRING_URLS_CAP) : undefined,
    referring_urls_total: referring.length > REFERRING_URLS_CAP ? referring.length : undefined,
    rich_results: summarizeRichResults(result.richResultsResult),
    amp: summarizeAmp(result.ampResult),
    inspection_link: str(result.inspectionResultLink),
  });
};

// ---- sitemaps --------------------------------------------------------------

/**
 * One sitemap. `contents[].indexed` is left out on purpose: Google marks it
 * "Deprecated; do not use" and returns 0 for it, which reads as "nothing is
 * indexed" — the Pages report (or gsc_inspect_url) is where that lives now.
 */
export const shapeSitemap = (value: unknown): Rec => {
  const s = rec(value);
  const contents = arr(s.contents).map((c) =>
    compact({ type: str(rec(c).type), submitted: num(rec(c).submitted) }),
  );
  return compact({
    path: str(s.path),
    type: str(s.type),
    last_submitted: str(s.lastSubmitted),
    last_downloaded: str(s.lastDownloaded),
    is_pending: typeof s.isPending === "boolean" ? s.isPending : undefined,
    is_sitemaps_index: typeof s.isSitemapsIndex === "boolean" ? s.isSitemapsIndex : undefined,
    warnings: num(s.warnings) ?? 0,
    errors: num(s.errors) ?? 0,
    contents: contents.length > 0 ? contents : undefined,
  });
};
