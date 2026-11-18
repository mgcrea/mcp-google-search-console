import type { McpServer } from "@modelcontextprotocol/server";

import type { AuthController } from "#/auth/controller";
import type { GscClient } from "#/client/gsc";
import type { Config } from "#/config";
import { registerAnalyticsTools } from "#/tools/analytics";
import { registerAuthTools } from "#/tools/auth";
import { registerInspectionTools } from "#/tools/inspection";
import { registerRequestTool } from "#/tools/request";
import { registerSitemapReadTools, registerSitemapWriteTools } from "#/tools/sitemaps";
import { registerSiteTools } from "#/tools/sites";

export type ToolContext = {
  config: Config;
  /** Register the mutating tools too. Off by default — see GSC_ALLOW_WRITES. */
  allowWrites: boolean;
  /** An OAuth client is configured, so a login is possible (it may not have happened yet). */
  hasCredentials: boolean;
  auth: AuthController;
  /** The clock for default date ranges (injectable for tests). */
  now: () => Date;
};

/**
 * Register the tools. All gating lives here.
 *
 * - The auth tools are always registered, so an unconfigured server explains
 *   itself instead of closing the connection.
 * - The read tools are registered as soon as an OAuth client is configured,
 *   even before anyone has logged in: gsc_auth_login can then complete in the
 *   same session without a restart, and until it does each read answers with
 *   "call gsc_auth_login" rather than not existing.
 * - The write tools (sitemap submit and delete) are registered only with
 *   GSC_ALLOW_WRITES on. Not refused: absent, so they cannot be called.
 *   gsc_request is always registered once configured, but its method enum
 *   only widens past GET with writes on.
 */
export const registerTools = (server: McpServer, client: GscClient, ctx: ToolContext): void => {
  registerAuthTools(server, client, ctx);
  if (!ctx.hasCredentials) return;

  registerSiteTools(server, client, ctx);
  registerAnalyticsTools(server, client, ctx);
  registerInspectionTools(server, client, ctx);
  registerSitemapReadTools(server, client, ctx);
  registerRequestTool(server, client, ctx);

  if (ctx.allowWrites) registerSitemapWriteTools(server, client, ctx);
};
