import { z } from "zod";

import { GscApiError, PreconditionError, WritesDisabledError } from "#/client/errors";
import type { GscClient } from "#/client/gsc";
import type { Resolution } from "#/sites/resolve";

export type ToolResult = {
  content: { type: "text"; text: string }[];
  isError?: boolean;
};

/**
 * Compact, not pretty-printed: `null, 2` adds 19-41% to every response, and
 * no model needs the indentation.
 */
export const ok = (data: unknown): ToolResult => ({
  content: [{ type: "text", text: JSON.stringify(data ?? { ok: true }) }],
});

/**
 * `extra` is spread at the top level, so a `remedy` lands beside the error
 * rather than inside the upstream envelope, where it gets skimmed past.
 */
export const fail = (message: string, extra?: Record<string, unknown>): ToolResult => ({
  content: [{ type: "text", text: JSON.stringify({ error: message, ...extra }) }],
  isError: true,
});

/** The structured half of an error, shared by fail() and per-item batch errors. */
export const errorFields = (err: unknown): Record<string, unknown> => {
  if (err instanceof GscApiError) {
    return {
      error: err.message,
      ...(err.remedy ? { remedy: err.remedy } : {}),
      status: err.status,
      ...(err.reason ? { reason: err.reason } : {}),
    };
  }
  if (err instanceof PreconditionError) {
    return {
      error: err.message,
      ...(err.remedy ? { remedy: err.remedy } : {}),
      ...(err.details ? { details: err.details } : {}),
    };
  }
  if (err instanceof Error) return { error: err.message };
  return { error: "Unknown error", details: err };
};

/** Render a thrown value as a tool error, preserving upstream detail. */
export const toFailure = (err: unknown): ToolResult => {
  if (err instanceof GscApiError) {
    const { error, ...rest } = errorFields(err);
    return fail(String(error), {
      ...rest,
      ...(err.errors !== undefined ? { details: err.errors } : {}),
    });
  }
  if (err instanceof WritesDisabledError) return fail(err.message);
  const { error, ...rest } = errorFields(err);
  return fail(String(error), rest);
};

/** Run a tool body, JSON-formatting the result and turning errors into a tool error. */
export const wrap = async <T>(fn: () => Promise<T>): Promise<ToolResult> => {
  try {
    return ok(await fn());
  } catch (err) {
    return toFailure(err);
  }
};

export const UNKNOWN_ACCOUNT = "unknown (the login did not grant the email scope)";

/**
 * Run a body that reads or writes one property, stamping the signed-in account
 * and the resolved property beside the result (rule 11). The account decides
 * which properties exist at all, and `site` resolution may pick a domain
 * property for a bare host, so both are the only way the conversation can see
 * whose data, and which slice of it, this is.
 */
export const scopedToSite = <T extends Record<string, unknown>>(
  client: GscClient,
  site: string,
  fn: (resolved: Resolution) => Promise<T>,
): Promise<ToolResult> =>
  wrap(async () => {
    const resolved = await client.resolveSite(site);
    const data = await fn(resolved);
    return {
      account: client.account() ?? UNKNOWN_ACCOUNT,
      site: resolved.siteUrl,
      ...(resolved.note ? { resolved_site: { from: site, note: resolved.note } } : {}),
      ...data,
    };
  });

/**
 * Refuse a platform property (a YouTube, Instagram, TikTok or X profile) where
 * the call needs the property to own URLs: URL Inspection and sitemaps.
 */
export const assertHasUrls = (resolved: Resolution, what: string): void => {
  if (resolved.kind !== "platform") return;
  throw new PreconditionError(
    `${resolved.siteUrl} is a platform property (a profile on YouTube, Instagram, TikTok or X), ` +
      `which has no URLs of its own, so ${what} does not apply to it.`,
    {
      remedy:
        "Platform properties have search analytics only (gsc_query_search_analytics, " +
        "gsc_compare_periods). Pass a domain or URL-prefix property here.",
    },
  );
};

/** Like scopedToSite, for calls that name no property (list_sites, request). */
export const scopedToAccount = <T extends Record<string, unknown>>(
  client: GscClient,
  fn: () => Promise<T>,
): Promise<ToolResult> =>
  wrap(async () => {
    const data = await fn();
    return { account: client.account() ?? UNKNOWN_ACCOUNT, ...data };
  });

/** Drop undefined values so we never send `{"startRow": undefined}` upstream. */
export const compact = <T extends Record<string, unknown>>(obj: T): Partial<T> =>
  Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined)) as Partial<T>;

// ---- arg atoms -------------------------------------------------------------

export const siteArg = z
  .string()
  .trim()
  .min(1)
  .describe(
    'The Search Console property, e.g. "sc-domain:example.com" (a domain property: every protocol and ' +
      'subdomain), "https://www.example.com/" (a URL-prefix property: exactly that scheme, host and ' +
      'path) or "sc-creator-profile:tiktok.com/user/xyz" (a platform property: a YouTube, Instagram, ' +
      'TikTok or X profile, which can also be named by its handle, e.g. "@xyz"). A bare "example.com" ' +
      "or a URL without its trailing slash is resolved against the properties this account can see, " +
      "preferring the domain property; the response's `site` says which property was read. " +
      "gsc_list_sites lists them.",
  );

export const dateArg = (what: string) =>
  z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, "A date is YYYY-MM-DD, e.g. 2026-11-01.")
    .optional()
    .describe(
      `${what}, YYYY-MM-DD, inclusive, a calendar day in Pacific time (America/Los_Angeles) — ` +
        "Search Console's own day boundary, not UTC.",
    );

export const DIMENSIONS = [
  "date",
  "hour",
  "query",
  "page",
  "country",
  "device",
  "searchAppearance",
  "brandedClassification",
] as const;
export type Dimension = (typeof DIMENSIONS)[number];

export const FILTER_DIMENSIONS = [
  "query",
  "page",
  "country",
  "device",
  "searchAppearance",
  "brandedClassification",
] as const;

export const SEARCH_TYPES = [
  "web",
  "image",
  "video",
  "news",
  "discover",
  "googleNews",
  "webMultimodal",
] as const;

export const typeArg = z
  .enum(SEARCH_TYPES)
  .default("web")
  .describe(
    "Which Google surface: web (default, Search's main results), image, video, news (the News tab in " +
      "Search), discover, googleNews (news.google.com and the News app), webMultimodal (Lens, Circle " +
      "to Search, image uploads). discover and googleNews have no query dimension and no position.",
  );

/** The first day Search Console has generative AI performance data for. */
export const GENERATIVE_AI_START = "2026-05-18";

/** The search types a generativeAi scope works with. */
export const GENERATIVE_AI_TYPES: readonly string[] = ["web", "webMultimodal", "discover"];

export const scopeArg = z
  .enum(["overall", "generativeAi"])
  .optional()
  .describe(
    "overall (Google's default): every appearance, generative AI features included. generativeAi: " +
      "only appearances in generative AI features (AI Overviews and AI Mode in Search, the AI " +
      `features in Discover), with data from ${GENERATIVE_AI_START} on. generativeAi works with ` +
      "type web, webMultimodal or discover, has no position, and cannot be grouped or filtered by " +
      "query. A period with no generative AI impressions returns no rows.",
  );

export const filtersArg = z
  .array(
    z.object({
      dimension: z
        .enum(FILTER_DIMENSIONS)
        .describe("Dimension to filter on (date and hour cannot be filtered: use the dates)."),
      operator: z
        .enum([
          "equals",
          "notEquals",
          "contains",
          "notContains",
          "includingRegex",
          "excludingRegex",
        ])
        .default("equals")
        .describe(
          "How to compare. Regex operators use RE2 syntax. brandedClassification supports only equals.",
        ),
      expression: z
        .string()
        .min(1)
        .max(4096)
        .describe(
          'The value, e.g. "/blog/" with contains on page. country is ISO 3166-1 alpha-3 (e.g. "fra"); ' +
            "device is DESKTOP, MOBILE or TABLET; brandedClassification is BRANDED or NON_BRANDED.",
        ),
    }),
  )
  .max(20)
  .optional()
  .describe(
    'Filters, all AND-ed together, e.g. [{"dimension":"page","operator":"contains","expression":"/blog/"}]. ' +
      "Filtering by page or query costs as much load quota as grouping by it.",
  );

export type Filter = { dimension: string; operator: string; expression: string };

export const confirmArg = z
  .literal(true)
  .describe(
    "Must be true. Explicit acknowledgement that this changes the property in Search Console.",
  );

export const sitemapUrlArg = z
  .string()
  .regex(/^https?:\/\/\S+$/, "A sitemap is identified by its full http(s) URL.")
  .describe(
    'Full URL of the sitemap, e.g. "https://www.example.com/sitemap.xml" — the `path` from ' +
      "gsc_list_sitemaps.",
  );
