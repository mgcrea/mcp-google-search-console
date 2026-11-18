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
import { errorFields, scopedToSite, siteArg } from "#/tools/util";

export const INSPECT_PATH = "/v1/urlInspection/index:inspect";
export const BATCH_CONCURRENCY = 3;
export const BATCH_MAX = 20;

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
  _ctx: ToolContext,
): void => {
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
        "QUOTA: 2,000 inspections per day and 600 per minute per property; for several URLs use " +
        "gsc_inspect_urls.",
      inputSchema: z.object({ site: siteArg, url: urlArg, language_code: languageArg }),
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ site, url, language_code }) =>
      scopedToSite(client, site, async (resolved) => {
        assertInProperty(url, resolved);
        return { inspection: await inspect(client, resolved.siteUrl, url, language_code) };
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
        "or sign-in error the remaining URLs are skipped rather than burned.",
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
        return {
          quota_used: quotaUsed,
          summary: { ...summary, canonical_mismatches: mismatches },
          results,
        };
      }),
  );
};
