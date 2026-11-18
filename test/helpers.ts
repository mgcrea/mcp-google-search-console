import { Client, InMemoryTransport } from "@modelcontextprotocol/client";

import { staticTokenProvider, type TokenProvider } from "#/client/auth";
import { createMemoryTokenStore, TOKEN_FILE_VERSION, type TokenStore } from "#/client/tokens";
import { loadConfig, SCOPE_MANAGE, type Config } from "#/config";
import { createServer } from "#/server";
import type { SiteEntry } from "#/sites/resolve";

/**
 * A config path that cannot exist, so the developer's own
 * ~/.config/google-search-console/config.json never leaks into the suite. The
 * token file is never touched either: every harness gets a memory store.
 */
export const ABSENT_CONFIG = "/nonexistent/google-search-console/config.json";

export const CLIENT_ENV = {
  GSC_CLIENT_ID: "test.apps.googleusercontent.com",
  GSC_CLIENT_SECRET: "test-secret",
};
export const WRITE_ENV = { ...CLIENT_ENV, GSC_ALLOW_WRITES: "1" };

export const ACCOUNT = "owner@example.com";

/** 2026-11-18 04:00 in Los Angeles. */
export const NOW = new Date("2026-11-18T12:00:00Z");

export const SITES: SiteEntry[] = [
  { siteUrl: "sc-domain:example.com", permissionLevel: "siteOwner" },
  { siteUrl: "https://www.example.com/", permissionLevel: "siteFullUser" },
  { siteUrl: "http://www.example.com/", permissionLevel: "siteRestrictedUser" },
  { siteUrl: "https://blog.other.org/", permissionLevel: "siteOwner" },
  { siteUrl: "https://unverified.net/", permissionLevel: "siteUnverifiedUser" },
];

export const jsonResponse = (
  body: unknown,
  init: { status?: number; headers?: Record<string, string> } = {},
): Response =>
  new Response(body === undefined ? null : JSON.stringify(body), {
    status: init.status ?? 200,
    headers: { "content-type": "application/json", ...init.headers },
  });

export const googleError = (status: number, reason: string, message = "nope"): Response =>
  jsonResponse(
    { error: { code: status, message, errors: [{ reason, domain: "global", message }] } },
    { status },
  );

export type Call = { method: string; url: URL; headers: Record<string, string>; body: unknown };

/** A route: return a Response to answer, or undefined to fall through. */
export type Route = (call: Call) => Response | Promise<Response | undefined> | undefined;

/** Answers sites.list with `sites`, which every site-scoped tool asks first. */
export const sitesRoute =
  (sites: SiteEntry[] = SITES): Route =>
  (call) =>
    call.method === "GET" && call.url.pathname === "/webmasters/v3/sites"
      ? jsonResponse({ siteEntry: sites })
      : undefined;

/** Match a request by method and exact (still-encoded) pathname. */
export const on =
  (method: string, pathname: string, answer: (call: Call) => Response | Promise<Response>): Route =>
  (call) =>
    call.method === method && call.url.pathname === pathname ? answer(call) : undefined;

/**
 * A fetch that records every call and answers from the routes in order. An
 * unmatched request fails loudly, so a test never passes by accident on a
 * request it did not expect.
 */
export const routedFetch = (routes: Route[]) => {
  const calls: Call[] = [];
  const impl = async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(String(input));
    const headers = Object.fromEntries(
      Object.entries((init.headers ?? {}) as Record<string, string>).map(([k, v]) => [
        k.toLowerCase(),
        v,
      ]),
    );
    let body: unknown = init.body;
    if (typeof body === "string" && headers["content-type"]?.includes("json"))
      body = JSON.parse(body);
    const call: Call = { method: init.method ?? "GET", url, headers, body };
    calls.push(call);
    for (const route of routes) {
      const res = await route(call);
      if (res) return res;
    }
    throw new Error(`unexpected request: ${call.method} ${url.toString()}`);
  };
  return { fetch: impl as typeof fetch, calls };
};

export const signedInStore = (over: Record<string, unknown> = {}): TokenStore =>
  createMemoryTokenStore({
    version: TOKEN_FILE_VERSION,
    clientId: CLIENT_ENV.GSC_CLIENT_ID,
    scopes: [SCOPE_MANAGE, "openid", "https://www.googleapis.com/auth/userinfo.email"],
    accessToken: "access",
    refreshToken: "refresh",
    expiresAt: Date.now() + 3_600_000,
    obtainedAt: Date.now(),
    email: ACCOUNT,
    ...over,
  });

export const connect = async (
  env: Record<string, string> = CLIENT_ENV,
  opts: {
    routes?: Route[];
    sites?: SiteEntry[];
    tokenProvider?: TokenProvider;
    tokenStore?: TokenStore;
    /** Build the real OAuth token provider from the store instead of a static token. */
    realAuth?: boolean;
    /** A config file to read instead of none at all. */
    configPath?: string;
  } = {},
) => {
  const config: Config = loadConfig(
    { ...env, HOME: "/nonexistent" },
    opts.configPath ?? ABSENT_CONFIG,
  );
  const { fetch, calls } = routedFetch([...(opts.routes ?? []), sitesRoute(opts.sites)]);
  const { server } = createServer({
    config,
    fetch,
    tokenStore: opts.tokenStore ?? signedInStore(),
    ...(opts.realAuth
      ? {}
      : { tokenProvider: opts.tokenProvider ?? staticTokenProvider("test-token", ACCOUNT) }),
    openBrowser: async () => ({ opened: false, reason: "test" }),
    retryBackoff: () => 1,
    now: () => NOW,
  });

  // Both halves of a linked pair must come from the SAME package: v2 exports
  // InMemoryTransport from both /client and /server, and the two copies keep
  // private state that does not cross. Mixing them makes the pair hang.
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

  return {
    client,
    calls,
    /** Calls other than the sites.list every scoped tool makes first. */
    apiCalls: (): Call[] => calls.filter((c) => c.url.pathname !== "/webmasters/v3/sites"),
    toolNames: async (): Promise<string[]> =>
      (await client.listTools()).tools.map((t) => t.name).toSorted(),
    tool: async (name: string) => (await client.listTools()).tools.find((t) => t.name === name),
    call: async (name: string, args: Record<string, unknown> = {}) => {
      // A schema violation is rejected by the SDK at the protocol layer and
      // never reaches the tool body, so the harness reports it as an error.
      let res;
      try {
        res = await client.callTool({ name, arguments: args });
      } catch (err) {
        return { isToolError: true, rejected: true, error: String(err) } as Record<string, unknown>;
      }
      const text = (res.content as { type: string; text: string }[])[0]?.text ?? "{}";
      try {
        return { ...JSON.parse(text), isToolError: res.isError === true } as Record<
          string,
          unknown
        >;
      } catch {
        return { isToolError: res.isError === true, error: text } as Record<string, unknown>;
      }
    },
  };
};

export type Harness = Awaited<ReturnType<typeof connect>>;
