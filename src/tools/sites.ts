import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

import type { GscClient } from "#/client/gsc";
import { siteKind } from "#/sites/resolve";
import type { ToolContext } from "#/tools/index";
import { scopedToAccount } from "#/tools/util";

export const registerSiteTools = (
  server: McpServer,
  client: GscClient,
  _ctx: ToolContext,
): void => {
  server.registerTool(
    "gsc_list_sites",
    {
      title: "Search Console: List Sites",
      description:
        "The Search Console properties the signed-in account can see, each with its exact `site_url` " +
        "(pass it as `site` to the other tools), `kind` and `permission_level`. A domain property " +
        "(sc-domain:example.com) covers every protocol and subdomain; a URL-prefix property " +
        "(https://www.example.com/) covers exactly that scheme, host and path, so http, https and www " +
        "are separate properties with separate data. A platform property " +
        "(sc-creator-profile:tiktok.com/user/xyz) is a YouTube, Instagram, TikTok or X profile as it " +
        "shows on Google Search, listed with its `platform` and `handle`: it has search analytics " +
        "only. siteUnverifiedUser means listed but unreadable. " +
        "Always fetches fresh; costs one request.",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async () =>
      scopedToAccount(client, async () => {
        const sites = await client.listSites({ fresh: true });
        return {
          count: sites.length,
          sites: sites
            .map((s) => ({
              site_url: s.siteUrl,
              kind: siteKind(s.siteUrl),
              permission_level: s.permissionLevel,
              ...(s.platformProperty?.platform ? { platform: s.platformProperty.platform } : {}),
              ...(s.platformProperty?.handle ? { handle: s.platformProperty.handle } : {}),
            }))
            .toSorted((a, b) => a.site_url.localeCompare(b.site_url)),
        };
      }),
  );
};
