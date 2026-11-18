import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

import { PreconditionError, WritesDisabledError } from "#/client/errors";
import type { GscClient } from "#/client/gsc";
import { API_BASE_URL } from "#/config";
import type { ToolContext } from "#/tools/index";
import { scopedToAccount } from "#/tools/util";

export const ALLOWED_PREFIXES = ["/webmasters/v3/", "/v1/urlInspection/"];

const refuse = (path: string, why: string): PreconditionError =>
  new PreconditionError(`"${path}" is not an allowed Search Console path: ${why}.`, {
    remedy:
      'Pass a path under /webmasters/v3/ or /v1/urlInspection/, e.g. "/webmasters/v3/sites", with the ' +
      "property URL-encoded as one segment (sc-domain:example.com → sc-domain%3Aexample.com) and query " +
      "parameters in `query`, not in the path.",
  });

/**
 * A path under one of the two Search Console API roots, and nothing else. The
 * bearer token is a Google token that other googleapis.com APIs would accept
 * too, so a path that climbs out (`/webmasters/v3/../../oauth2/v3/userinfo`,
 * or its percent-encoded `%2e%2e` form, which the URL parser also resolves —
 * the 2026-11-10 mcp-youtube review found exactly that escape) must never go
 * out. Checked three ways: on the raw string, on the decoded string, and on
 * the URL as the parser resolves it.
 */
export const assertSafePath = (path: string): void => {
  if (!path.startsWith("/") || path.startsWith("//")) {
    throw refuse(path, "it must be a path starting with a single /, not a URL");
  }
  // An unencoded URL inside the path ("/webmasters/v3/sites/https://x/") is
  // refused too: the property must be one encoded segment.
  if (path.includes("://")) throw refuse(path, "absolute URLs are not accepted");
  if (path.includes("\\")) throw refuse(path, "backslashes are not accepted");
  if (path.includes("?") || path.includes("#")) {
    throw refuse(path, "query parameters belong in `query`");
  }
  // An encoded dot is never needed — encodeURIComponent leaves dots alone —
  // and an encoded percent is how a double-encoded `..` would sneak past.
  if (/%2e|%25|%5c|%00/i.test(path)) {
    throw refuse(path, "encoded dots, percent signs, backslashes and NULs are not accepted");
  }
  let decoded: string;
  try {
    decoded = decodeURIComponent(path);
  } catch {
    throw refuse(path, "it is not validly percent-encoded");
  }
  // Decoded, a property segment legitimately contains "https://x/", but never
  // a `..` segment or a backslash.
  if (decoded.split("/").some((segment) => segment === ".." || segment === ".")) {
    throw refuse(path, "dot segments are not accepted");
  }
  const hasControl = [...decoded].some((ch) => ch.charCodeAt(0) < 0x20 || ch === "\u007f");
  if (decoded.includes("\\") || hasControl) {
    throw refuse(path, "control characters and backslashes are not accepted");
  }
  const base = new URL(API_BASE_URL);
  const resolved = new URL(path, base);
  if (resolved.origin !== base.origin) throw refuse(path, "it leaves the API host");
  if (!ALLOWED_PREFIXES.some((prefix) => resolved.pathname.startsWith(prefix))) {
    throw refuse(path, "it is outside /webmasters/v3/ and /v1/urlInspection/");
  }
  if (resolved.pathname !== path)
    throw refuse(path, "it does not survive URL normalization unchanged");
};

/**
 * `/webmasters/v3/sites` and `/webmasters/v3/sites/{site}` themselves: PUT adds a
 * property to the account, DELETE removes it (with its owners' verification
 * state) — account-level changes far past "manage sitemaps", which is all
 * GSC_ALLOW_WRITES is meant to unlock. Refused even with writes on. Anything
 * below a property (`.../sitemaps/...`) is unaffected. Called after
 * assertSafePath, so the path is already normalized.
 */
const PROPERTY_PATH = /^\/webmasters\/v3\/sites(\/[^/]+)?\/?$/;

export const assertNotPropertyWrite = (method: string, path: string): void => {
  if ((method === "PUT" || method === "DELETE") && PROPERTY_PATH.test(path)) {
    throw new PreconditionError(
      `gsc_request refuses ${method} ${path}: that adds or removes a Search Console property, which ` +
        "this server never does, even with writes enabled.",
      {
        remedy:
          "Add or remove properties in Search Console itself (https://search.google.com/search-console). " +
          "Sitemaps go through gsc_submit_sitemap and gsc_delete_sitemap.",
      },
    );
  }
};

export const registerRequestTool = (
  server: McpServer,
  client: GscClient,
  ctx: ToolContext,
): void => {
  const methods = ctx.allowWrites
    ? (["GET", "POST", "PUT", "DELETE"] as const)
    : (["GET"] as const);

  server.registerTool(
    "gsc_request",
    {
      title: "Search Console: Request",
      description:
        "Escape hatch: call a Search Console API endpoint that has no dedicated tool. The path must be " +
        "under /webmasters/v3/ (sites, sitemaps, searchAnalytics) or /v1/urlInspection/, with the " +
        "property URL-encoded as one segment, e.g. GET /webmasters/v3/sites/sc-domain%3Aexample.com. " +
        "Returns the raw response, unshaped — prefer the dedicated tools, which resolve the property " +
        "and name the fields. " +
        (ctx.allowWrites
          ? "Writes are ENABLED: POST/PUT/DELETE go straight to Search Console (DELETE also needs " +
            "confirm: true) — check the path and body before calling. Adding or removing a property " +
            "(PUT/DELETE /webmasters/v3/sites/{site}) is refused."
          : "Writes are DISABLED: only GET is permitted, so the POST-only search analytics and URL " +
            "inspection endpoints are reachable only through their dedicated tools. Set " +
            "GSC_ALLOW_WRITES=1 to allow other methods."),
      inputSchema: z.object({
        method: z.enum(methods).default("GET").describe("HTTP method."),
        path: z
          .string()
          .min(1)
          .describe(
            'Path on searchconsole.googleapis.com, e.g. "/webmasters/v3/sites" or ' +
              '"/webmasters/v3/sites/https%3A%2F%2Fwww.example.com%2F/sitemaps".',
          ),
        query: z
          .record(z.string(), z.union([z.string(), z.number(), z.boolean()]))
          .optional()
          .describe(
            'Query parameters, e.g. {"sitemapIndex": "https://www.example.com/sitemap.xml"}.',
          ),
        body: z.record(z.string(), z.unknown()).optional().describe("JSON body for POST/PUT."),
        ...(ctx.allowWrites
          ? {
              confirm: z
                .literal(true)
                .optional()
                .describe(
                  "Required (true) for DELETE: explicit acknowledgement that it removes something.",
                ),
            }
          : {}),
      }),
      annotations: {
        readOnlyHint: !ctx.allowWrites,
        destructiveHint: ctx.allowWrites,
        openWorldHint: true,
      },
    },
    async (args) =>
      scopedToAccount(client, async () => {
        const { method, path, query, body } = args;
        // Belt and braces: the enum already excludes writes, but a client could
        // hand-roll a request that skips schema validation.
        if (!ctx.allowWrites && method !== "GET")
          throw new WritesDisabledError(`gsc_request ${method}`);
        if (method === "DELETE" && (args as { confirm?: boolean }).confirm !== true) {
          throw new PreconditionError("DELETE through gsc_request requires confirm: true.");
        }
        if (body && (method === "GET" || method === "DELETE")) {
          throw new PreconditionError(
            `A ${method} request cannot carry a body; drop \`body\` or use POST/PUT.`,
          );
        }
        assertSafePath(path);
        assertNotPropertyWrite(method, path);
        const response = await client.request(method, path, {
          ...(query ? { query } : {}),
          ...(body ? { body } : {}),
        });
        return { response };
      }),
  );
};
