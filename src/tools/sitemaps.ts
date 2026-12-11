import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

import { sitePath, type GscClient } from "#/client/gsc";
import { shapeSitemap, type Rec } from "#/client/shape";
import type { ToolContext } from "#/tools/index";
import { assertHasUrls, confirmArg, scopedToSite, siteArg, sitemapUrlArg } from "#/tools/util";

const sitemapPath = (siteUrl: string, feedpath: string): string =>
  `${sitePath(siteUrl)}/sitemaps/${encodeURIComponent(feedpath)}`;

export const registerSitemapReadTools = (
  server: McpServer,
  client: GscClient,
  _ctx: ToolContext,
): void => {
  server.registerTool(
    "gsc_list_sitemaps",
    {
      title: "Search Console: List Sitemaps",
      description:
        "The sitemaps submitted for a property (or, with sitemap_index, the child sitemaps listed in " +
        "that index): path, type, last submitted and last downloaded times, whether processing is " +
        "pending, warning and error counts, and submitted URL counts per content type. Google no " +
        "longer reports an indexed count here — use gsc_inspect_url for a page's index status.",
      inputSchema: z.object({
        site: siteArg,
        sitemap_index: sitemapUrlArg
          .optional()
          .describe(
            'A sitemap index URL, e.g. "https://www.example.com/sitemap_index.xml", to list the ' +
              "sitemaps inside it instead of the submitted ones.",
          ),
      }),
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ site, sitemap_index }) =>
      scopedToSite(client, site, async (resolved) => {
        assertHasUrls(resolved, "a sitemap");
        const res = await client.get<{ sitemap?: unknown[] }>(
          `${sitePath(resolved.siteUrl)}/sitemaps`,
          sitemap_index ? { sitemapIndex: sitemap_index } : undefined,
        );
        const sitemaps = (res?.sitemap ?? []).map(shapeSitemap);
        return { count: sitemaps.length, sitemaps };
      }),
  );

  server.registerTool(
    "gsc_get_sitemap",
    {
      title: "Search Console: Get Sitemap",
      description:
        "One submitted sitemap's processing status: last submitted and downloaded, pending, whether " +
        "it is an index, warning and error counts, and submitted URL counts per content type. A 404 " +
        "means it was never submitted for this property (gsc_list_sitemaps lists those that were).",
      inputSchema: z.object({ site: siteArg, sitemap_url: sitemapUrlArg }),
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ site, sitemap_url }) =>
      scopedToSite(client, site, async (resolved) => {
        assertHasUrls(resolved, "a sitemap");
        return {
          sitemap: shapeSitemap(await client.get<Rec>(sitemapPath(resolved.siteUrl, sitemap_url))),
        };
      }),
  );
};

/** Registered only with GSC_ALLOW_WRITES on — see tools/index.ts. */
export const registerSitemapWriteTools = (
  server: McpServer,
  client: GscClient,
  _ctx: ToolContext,
): void => {
  server.registerTool(
    "gsc_submit_sitemap",
    {
      title: "Search Console: Submit Sitemap",
      description:
        "Submit (or resubmit) a sitemap URL for a property, so Google fetches it. Idempotent: " +
        "resubmitting an existing sitemap just asks Google to fetch it again. Google downloads it " +
        "asynchronously — check gsc_get_sitemap later (is_pending, last_downloaded, errors). It does " +
        "not make Google index anything faster than crawling would.",
      inputSchema: z.object({ site: siteArg, sitemap_url: sitemapUrlArg }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ site, sitemap_url }) =>
      scopedToSite(client, site, async (resolved) => {
        assertHasUrls(resolved, "a sitemap");
        await client.request("PUT", sitemapPath(resolved.siteUrl, sitemap_url));
        return {
          submitted: sitemap_url,
          next_step:
            "Google fetches it asynchronously; call gsc_get_sitemap in a while to see the result.",
        };
      }),
  );

  server.registerTool(
    "gsc_delete_sitemap",
    {
      title: "Search Console: Delete Sitemap",
      description:
        "Remove a submitted sitemap from a property's Sitemaps report, so Google stops reading it from " +
        "this submission. It does not delete the file or de-index any URL, and Google may still find " +
        "the sitemap through robots.txt. Its processing history in Search Console is lost; it can be " +
        "resubmitted with gsc_submit_sitemap.",
      inputSchema: z.object({ site: siteArg, sitemap_url: sitemapUrlArg, confirm: confirmArg }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ site, sitemap_url }) =>
      scopedToSite(client, site, async (resolved) => {
        assertHasUrls(resolved, "a sitemap");
        await client.request("DELETE", sitemapPath(resolved.siteUrl, sitemap_url));
        return { deleted: sitemap_url };
      }),
  );
};
