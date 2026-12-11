import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

import {
  GscApiError,
  isQuotaReason,
  PreconditionError,
  SignInRequiredError,
} from "#/client/errors";
import type { GscClient } from "#/client/gsc";
import { shapeInspection, type Rec } from "#/client/shape";
import { urlInProperty, type Resolution } from "#/sites/resolve";
import type { ToolContext } from "#/tools/index";
import { assertHasUrls, errorFields, scopedToSite, siteArg } from "#/tools/util";

export const INSPECT_PATH = "/v1/urlInspection/index:inspect";
export const BATCH_CONCURRENCY = 3;
export const BATCH_MAX = 20;

/**
 * Search Console's "Request indexing" button has no API: URL Inspection is
 * read-only, and the Indexing API is limited to JobPosting and BroadcastEvent
 * pages. Without saying so, an agent hunts for a tool that does not exist, or
 * concludes nothing can be done. So every non-PASS result names the routes that
 * do exist — worded for this install, since a read-only one has no sitemap tool.
 */
export const requestIndexingNote = (allowWrites: boolean): string =>
  "No API can request indexing: Search Console's Request indexing button has no API equivalent. " +
  "To ask Google to recrawl, open inspection_link (that URL's inspection page in Search Console; " +
  "if it is missing, inspect the URL there by hand) and click Request indexing. A person or a " +
  "browser-driving tool can do it; Google caps it per property per day without publishing the " +
  "number, so spend it on pages in `urls`, not `fix_first`. " +
  (allowWrites
    ? "The API-side signal is resubmitting the sitemap that lists the URL with gsc_submit_sitemap. "
    : "The API-side signal is resubmitting the sitemap that lists the URL: ask the user to do it in " +
      "Search Console, or to enable GSC_ALLOW_WRITES for gsc_submit_sitemap. ") +
  "Neither guarantees indexing.";

/** PASS means indexed; anything else (NEUTRAL, PARTIAL, FAIL, no verdict) may want a recrawl. */
const needsIndexing = (r: Rec): boolean => !("error" in r) && r.verdict !== "PASS";

/**
 * What Google saw at the last crawl that a recrawl request alone will not get
 * past — its live test refuses a noindex or blocked page. Reported, not
 * filtered: if the page has since been fixed, requesting indexing is exactly
 * the right next step.
 */
export const indexingBlocker = (r: Rec): string | undefined => {
  const state = typeof r.indexing_state === "string" ? r.indexing_state : "";
  if (state.startsWith("BLOCKED_")) return `${state} at the last crawl (noindex or robots).`;
  if (r.robots_txt_state === "DISALLOWED") return "robots.txt disallows this URL.";
  if (typeof r.page_fetch_state === "string" && r.page_fetch_state !== "SUCCESSFUL") {
    return `the last fetch failed: ${r.page_fetch_state}.`;
  }
  if (r.canonical_mismatch === true || typeof r.canonical_note === "string") {
    return "Google chose a different URL as canonical, so it indexes that one instead.";
  }
  return undefined;
};

const FIX_FIRST =
  "Fix it first if it still holds, then request indexing; if it is already fixed, request now.";

const urlArg = z
  .string()
  .regex(/^https?:\/\/\S+$/, "A full http(s) URL, e.g. https://www.example.com/page.")
  .describe(
    'The page to inspect, as a full URL, e.g. "https://www.example.com/pricing". It must belong to ' +
      "`site`: for a URL-prefix property it starts with the property URL; for a domain property its " +
      "host is the domain or a subdomain. Checked before any quota is spent.",
  );

const languageArg = z
  .string()
  .regex(/^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/, 'A BCP-47 tag, e.g. "en-US" or "fr".')
  .optional()
  .describe('BCP-47 language for the issue messages, e.g. "en-US" or "fr". Defaults to English.');

const assertInProperty = (url: string, resolved: Resolution): void => {
  if (!urlInProperty(url, resolved.siteUrl)) {
    throw new PreconditionError(
      `${url} is not inside the property ${resolved.siteUrl}, so Search Console cannot inspect it there.`,
      {
        remedy:
          resolved.kind === "url-prefix"
            ? "A URL-prefix property only covers URLs starting with it exactly (scheme and www " +
              "included). Pass the property that covers this URL; gsc_list_sites lists them."
            : "A domain property covers its domain and subdomains only. Pass the property that " +
              "covers this URL; gsc_list_sites lists them.",
      },
    );
  }
};

const inspect = async (
  client: GscClient,
  siteUrl: string,
  url: string,
  languageCode: string | undefined,
): Promise<Rec> => {
  const body = await client.request("POST", INSPECT_PATH, {
    body: { inspectionUrl: url, siteUrl, ...(languageCode ? { languageCode } : {}) },
  });
  return shapeInspection(body, url);
};

/**
 * Did Google count this call? A 429, a quota 403 or a refused token is turned
 * away before an inspection happens; anything else that reached Google is
 * assumed to have spent one. A best estimate: Google does not report usage.
 */
const spentQuota = (err: unknown): boolean =>
  err instanceof GscApiError &&
  !(err.status === 429 || err.status === 401 || err.status === 403 || isQuotaReason(err.reason));

/**
 * Why the rest of the batch should not be tried, or undefined. Quota,
 * permission and sign-in failures repeat for every URL. A network failure or
 * timeout gets one second chance, since two in a row are rarely a fluke.
 */
const stopReason = (err: unknown, networkFailures: number): string | undefined => {
  if (err instanceof GscApiError) {
    if (
      err.status === 429 ||
      err.status === 401 ||
      err.status === 403 ||
      isQuotaReason(err.reason)
    ) {
      return `an earlier URL failed with HTTP ${err.status}${err.reason ? ` ${err.reason}` : ""}, which would repeat for every URL.`;
    }
    return undefined;
  }
  if (err instanceof SignInRequiredError) return "not signed in (see the first error).";
  if (err instanceof PreconditionError) return undefined;
  return networkFailures >= 2 ? "repeated network failures reaching Google." : undefined;
};

export const registerInspectionTools = (
  server: McpServer,
  client: GscClient,
  ctx: ToolContext,
): void => {
  const note = requestIndexingNote(ctx.allowWrites);
  const sitemapRoute = ctx.allowWrites
    ? "resubmitting the sitemap with gsc_submit_sitemap"
    : "a sitemap resubmission, which needs GSC_ALLOW_WRITES or the user";
  server.registerTool(
    "gsc_inspect_url",
    {
      title: "Search Console: Inspect URL",
      description:
        "Google's index status for one URL, as Search Console's URL Inspection reports it: verdict " +
        '(PASS / NEUTRAL / FAIL), coverage state (e.g. "Crawled - currently not indexed"), robots.txt ' +
        "and noindex state, last crawl and fetch result, the canonical Google chose versus the one " +
        "the page declares (`canonical_mismatch` is true when they differ), sitemaps and referring " +
        "URLs it knows, and a rich-results summary. This is Google's indexed view, not a live test. " +
        "It cannot request indexing, and no tool can: the web UI's Request indexing button has no " +
        "API. A result that is not PASS carries `request_indexing` with the routes that exist " +
        `(the button on \`inspection_link\`, or ${sitemapRoute}), and \`fix_first\` when the last ` +
        "crawl saw a noindex, robots block, failed fetch or other canonical that a request alone " +
        "will not get past. " +
        "QUOTA: 2,000 inspections per day and 600 per minute per property; for several URLs use " +
        "gsc_inspect_urls.",
      inputSchema: z.object({ site: siteArg, url: urlArg, language_code: languageArg }),
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ site, url, language_code }) =>
      scopedToSite(client, site, async (resolved) => {
        assertHasUrls(resolved, "URL Inspection");
        assertInProperty(url, resolved);
        const inspection = await inspect(client, resolved.siteUrl, url, language_code);
        if (!needsIndexing(inspection)) return { inspection };
        const blocker = indexingBlocker(inspection);
        return {
          inspection,
          request_indexing: {
            note,
            ...(blocker ? { fix_first: `${blocker} ${FIX_FIRST}` } : {}),
          },
        };
      }),
  );

  server.registerTool(
    "gsc_inspect_urls",
    {
      title: "Search Console: Inspect URLs",
      description:
        `Inspect up to ${BATCH_MAX} URLs of one property, ${BATCH_CONCURRENCY} at a time, with the same ` +
        "per-URL fields as gsc_inspect_url plus a summary (verdicts, canonical mismatches). Prefer " +
        "this over calling gsc_inspect_url repeatedly — but each URL still costs one of the property's " +
        "2,000 daily inspections; `quota_used` estimates how many were spent. A URL that fails comes " +
        "back with its own `error` and `remedy` instead of failing the call; on a quota, permission " +
        "or sign-in error the remaining URLs are skipped rather than burned. It cannot request " +
        "indexing (no API can); when any URL is not PASS, `request_indexing` gives the routes that " +
        "exist once for the batch, with `urls` worth a recrawl request and `fix_first` for those " +
        "the last crawl saw blocked, failing or canonicalised elsewhere.",
      inputSchema: z.object({
        site: siteArg,
        urls: z
          .array(urlArg)
          .min(1)
          .max(BATCH_MAX)
          .describe(
            `1-${BATCH_MAX} full URLs inside \`site\`, e.g. ["https://www.example.com/a", ` +
              '"https://www.example.com/b"]. Duplicates are inspected once.',
          ),
        language_code: languageArg,
      }),
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ site, urls, language_code }) =>
      scopedToSite(client, site, async (resolved) => {
        assertHasUrls(resolved, "URL Inspection");
        const unique = [...new Set(urls)];
        const results: Rec[] = Array.from({ length: unique.length });
        let quotaUsed = 0;
        let stopped: string | undefined;
        let networkFailures = 0;
        let next = 0;

        const worker = async (): Promise<void> => {
          for (;;) {
            const index = next;
            next += 1;
            if (index >= unique.length) return;
            const url = unique[index] as string;
            if (!urlInProperty(url, resolved.siteUrl)) {
              results[index] = {
                url,
                error: `Not inside the property ${resolved.siteUrl}; not inspected (no quota spent).`,
              };
              continue;
            }
            if (stopped) {
              results[index] = { url, error: `Skipped: ${stopped}`, skipped: true };
              continue;
            }
            try {
              results[index] = await inspect(client, resolved.siteUrl, url, language_code);
              quotaUsed += 1;
            } catch (err) {
              results[index] = { url, ...errorFields(err) };
              if (spentQuota(err)) quotaUsed += 1;
              const isNetwork =
                !(err instanceof GscApiError) && !(err instanceof PreconditionError);
              if (isNetwork) networkFailures += 1;
              stopped ??= stopReason(err, networkFailures);
            }
          }
        };
        await Promise.all(
          Array.from({ length: Math.min(BATCH_CONCURRENCY, unique.length) }, worker),
        );

        const summary: Record<string, number> = {};
        for (const r of results) {
          // A result with no verdict (VERDICT_UNSPECIFIED is dropped) is not an error.
          const key =
            typeof r.verdict === "string"
              ? r.verdict.toLowerCase()
              : "error" in r
                ? "error"
                : "unknown";
          summary[key] = (summary[key] ?? 0) + 1;
        }
        const mismatches = results.filter((r) => r.canonical_mismatch === true).length;
        // Once for the batch, not per URL: twenty copies of the note would cost more than the results.
        const notIndexed = results.filter(needsIndexing);
        const ready: unknown[] = [];
        const fixFirst: { url: unknown; reason: string }[] = [];
        for (const r of notIndexed) {
          const blocker = indexingBlocker(r);
          if (blocker) fixFirst.push({ url: r.url, reason: blocker });
          else ready.push(r.url);
        }
        return {
          quota_used: quotaUsed,
          summary: { ...summary, canonical_mismatches: mismatches },
          ...(notIndexed.length > 0
            ? {
                request_indexing: {
                  note,
                  urls: ready,
                  ...(fixFirst.length > 0
                    ? { fix_first: fixFirst, fix_first_rule: FIX_FIRST }
                    : {}),
                },
              }
            : {}),
          results,
        };
      }),
  );
};
