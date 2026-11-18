import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

import type { GscClient } from "#/client/gsc";
import { fileMode } from "#/client/tokens";
import { requestedScopes, requiredScopes, setupInstructions } from "#/config";
import type { ToolContext } from "#/tools/index";
import { errorFields, UNKNOWN_ACCOUNT, wrap } from "#/tools/util";

export const QUOTA_NOTE =
  "Search Analytics: 1,200 queries/minute per property and per user, plus 10-minute and daily load " +
  "quotas that grouping or filtering by page or query and long date ranges use up fastest (wait ~15 " +
  "minutes when exceeded). URL Inspection: 2,000/day and 600/minute per property. Everything else: " +
  "20/second and 200/minute per user. Quota is free; there is no billing.";

/**
 * The auth tools double as the "Authenticate button" for supervisors that have
 * one: Bastion calls status, login and logout with no arguments and reads a
 * top-level boolean `signedIn` from the status reply. Keep those shapes stable.
 * All three are registered unconditionally — a supervisor calls them by name,
 * and a missing tool answers with a protocol error about nothing useful.
 */
export const registerAuthTools = (server: McpServer, client: GscClient, ctx: ToolContext): void => {
  const available = ["gsc_auth_status", "gsc_auth_login", "gsc_auth_logout"];

  server.registerTool(
    "gsc_auth_status",
    {
      title: "Search Console: Auth Status",
      description:
        "Whether the server is configured and signed in, which Google account the token belongs to " +
        "(the account decides which properties exist at all), how many properties it can read, the " +
        "granted scopes, whether the write tools are registered, and the quota model. When " +
        "unconfigured, returns the exact setup steps. Call this first when a tool you expected is " +
        "missing, a property is not found, or a setting seems to have no effect (`config_issues` " +
        "lists values that were clamped or ignored).",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () =>
      wrap(async () => {
        const configIssues =
          ctx.config.issues.length > 0 ? { config_issues: ctx.config.issues } : {};
        if (!ctx.hasCredentials) {
          return {
            configured: false,
            signedIn: false,
            ...configIssues,
            available_without_credentials: available,
            setup: setupInstructions(ctx.config),
          };
        }
        const status = ctx.auth.tokenProvider.describe();
        const tokenFile = ctx.auth.store.path;
        const mode = tokenFile ? fileMode(tokenFile) : undefined;
        let properties: Record<string, unknown> | undefined;
        if (status.signedIn) {
          try {
            const sites = await client.listSites({ fresh: true });
            properties = {
              count: sites.length,
              ...(sites.length === 0
                ? {
                    note:
                      "This account can read no properties. Sign in with the account that has " +
                      "access, or have an owner add it in Search Console → Settings → Users and permissions.",
                  }
                : {}),
            };
          } catch (err) {
            properties = errorFields(err);
          }
        }
        const pendingUrl = ctx.auth.pendingUrl();
        const lastError = ctx.auth.lastError();
        return {
          configured: true,
          signedIn: status.signedIn,
          ...configIssues,
          ...(status.signedIn
            ? {
                account: client.account() ?? UNKNOWN_ACCOUNT,
                properties,
                scopes: status.scopes,
                signed_in_at: new Date(status.obtainedAt).toISOString(),
              }
            : { reason: status.reason }),
          writes: ctx.allowWrites
            ? "ENABLED — gsc_submit_sitemap and gsc_delete_sitemap are registered, and gsc_request accepts POST/PUT/DELETE"
            : "disabled — set GSC_ALLOW_WRITES=1 to register gsc_submit_sitemap and gsc_delete_sitemap",
          required_scopes: requiredScopes(ctx.config),
          token_source: tokenFile
            ? {
                file: tokenFile,
                mode: mode === undefined ? "absent" : `0${mode.toString(8)}`,
                ...(mode !== undefined && (mode & 0o077) !== 0
                  ? { warning: `Readable by other users. Run: chmod 600 ${tokenFile}` }
                  : {}),
              }
            : "GSC_REFRESH_TOKEN (environment; a login here lasts until restart)",
          ...(pendingUrl
            ? {
                pending_login: {
                  authorize_url: pendingUrl,
                  note: "Waiting for the browser consent.",
                },
              }
            : {}),
          ...(lastError ? { last_login_error: lastError } : {}),
          ...(status.signedIn ? {} : { next_step: "Call gsc_auth_login." }),
          quota: QUOTA_NOTE,
        };
      }),
  );

  server.registerTool(
    "gsc_auth_login",
    {
      title: "Search Console: Login",
      description:
        "Sign in with Google: opens the consent screen in the browser and waits for it to finish, " +
        "then stores a refresh token (mode 600) and reports the signed-in account. Pick the Google " +
        "account that has access to the Search Console properties you want — the account, not any " +
        "argument, decides which properties are readable. The app is unverified, so Google shows a " +
        "warning first: Advanced → Go to (app). If no browser can be opened, or the wait runs out, " +
        "returns the authorize URL instead and keeps listening for 5 minutes; call gsc_auth_status " +
        "afterwards. Logging in again replaces the stored login.",
      inputSchema: z.object({
        open: z
          .boolean()
          .default(true)
          .describe("Open the consent screen in the default browser. false only returns the URL."),
        wait_seconds: z
          .number()
          .int()
          .min(0)
          .max(280)
          .default(120)
          .describe(
            "How long to wait for the consent to complete before returning the URL instead. " +
              "Defaults to 120.",
          ),
      }),
      // Not readOnly (it opens a browser and writes a token file), but not
      // gated behind writes: signing in changes nothing in Search Console, and
      // gating it would leave a read-only install unable to read anything.
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ open, wait_seconds }) =>
      wrap(async () => {
        if (!ctx.hasCredentials) {
          return {
            signedIn: false,
            error: "No OAuth client is configured, so there is nothing to log in to.",
            setup: setupInstructions(ctx.config),
          };
        }
        const outcome = await ctx.auth.login({ open, waitMs: wait_seconds * 1000 });
        if (!outcome.signedIn) {
          return {
            signedIn: false,
            pending: true,
            authorize_url: outcome.authorizeUrl,
            browser_opened: outcome.browser.opened,
            ...(outcome.browser.reason ? { browser_note: outcome.browser.reason } : {}),
            next_step:
              "Open authorize_url in a browser on this machine (the callback goes to 127.0.0.1), " +
              "approve, then call gsc_auth_status. The login listens for 5 minutes.",
          };
        }
        const { tokens } = outcome;
        return {
          signedIn: true,
          account: tokens.email ?? UNKNOWN_ACCOUNT,
          scopes: tokens.scopes,
          ...(tokens.email
            ? {}
            : {
                warning:
                  "The email scope was not granted, so responses cannot name the account. Log in " +
                  `again and leave every requested permission ticked (${requestedScopes(ctx.config).join(" ")}).`,
              }),
          note: "No restart needed: the Search Console tools use this login from the next call.",
        };
      }),
  );

  server.registerTool(
    "gsc_auth_logout",
    {
      title: "Search Console: Logout",
      description:
        "Revoke the stored refresh token at Google and delete it locally. Recoverable by calling " +
        "gsc_auth_login again.",
      // No `confirm`: a supervisor's Sign out calls this with no arguments, and
      // the action is recoverable in the time it takes to log in again.
      inputSchema: z.object({}),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async () =>
      wrap(async () => {
        const { hadLogin, revoked } = await ctx.auth.logout();
        return {
          signedIn: false,
          signedOut: hadLogin,
          revoked_at_google: revoked,
          ...(hadLogin && !revoked
            ? {
                note:
                  "Deleted locally, but Google did not confirm the revocation. Remove the app at " +
                  "https://myaccount.google.com/permissions to be sure.",
              }
            : {}),
        };
      }),
  );
};
