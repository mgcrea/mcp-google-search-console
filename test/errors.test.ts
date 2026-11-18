import { describe, expect, it } from "vitest";

import { oauthTokenProvider } from "#/client/auth";
import { OAuthError } from "#/client/oauth";
import { createMemoryTokenStore, TOKEN_FILE_VERSION, type StoredTokens } from "#/client/tokens";
import { SCOPE_READONLY } from "#/config";
import {
  ACCOUNT,
  CLIENT_ENV,
  connect,
  googleError,
  jsonResponse,
  on,
  WRITE_ENV,
} from "#test/helpers";

const QUERY_PATH = "/webmasters/v3/sites/sc-domain%3Aexample.com/searchAnalytics/query";
const SITEMAPS = "/webmasters/v3/sites/sc-domain%3Aexample.com/sitemaps";

describe("Google error envelopes become remedies", () => {
  it("403 permission names the signed-in account and the fix", async () => {
    const h = await connect(CLIENT_ENV, {
      routes: [
        on("POST", QUERY_PATH, () =>
          googleError(403, "forbidden", "User does not have sufficient permission for site."),
        ),
      ],
    });
    const res = await h.call("gsc_query_search_analytics", { site: "example.com" });
    expect(res.isToolError).toBe(true);
    expect(res.status).toBe(403);
    expect(res.reason).toBe("forbidden");
    expect(String(res.remedy)).toContain(ACCOUNT);
    expect(String(res.remedy)).toContain("Users and permissions");
    // A permission error is final: not retried.
    expect(h.apiCalls()).toHaveLength(1);
  });

  it("429 on search analytics explains the load quota and the 15-minute wait", async () => {
    const h = await connect(CLIENT_ENV, {
      routes: [
        on("POST", QUERY_PATH, () => googleError(429, "RATE_LIMIT_EXCEEDED", "Quota exceeded")),
      ],
    });
    const res = await h.call("gsc_query_search_analytics", {
      site: "example.com",
      dimensions: ["query"],
    });
    expect(res.isToolError).toBe(true);
    expect(String(res.remedy)).toContain("15 minutes");
    expect(String(res.remedy)).toContain("page or query");
    // Not retried: the load quota clears in ~15 minutes, so a retry only spends more of it.
    expect(h.apiCalls()).toHaveLength(1);
  });

  it("403 quotaExceeded is treated as quota, not permission", async () => {
    const h = await connect(CLIENT_ENV, {
      routes: [on("GET", SITEMAPS, () => googleError(403, "quotaExceeded"))],
    });
    const res = await h.call("gsc_list_sitemaps", { site: "sc-domain:example.com" });
    expect(String(res.remedy)).toContain("200 per minute");
    expect(h.apiCalls()).toHaveLength(1);
  });

  it("an API that is not enabled points at the console page", async () => {
    const h = await connect(CLIENT_ENV, {
      routes: [on("GET", "/webmasters/v3/sites", () => googleError(403, "accessNotConfigured"))],
    });
    const res = await h.call("gsc_list_sites");
    expect(String(res.remedy)).toContain(
      "https://console.cloud.google.com/apis/library/searchconsole.googleapis.com",
    );
  });

  it("invalid_grant becomes a sign-in request naming the 7-day Testing expiry", async () => {
    const provider = oauthTokenProvider({
      store: createMemoryTokenStore({
        version: TOKEN_FILE_VERSION,
        clientId: CLIENT_ENV.GSC_CLIENT_ID,
        scopes: [SCOPE_READONLY],
        refreshToken: "rt",
        expiresAt: 0,
        obtainedAt: 0,
      }),
      oauth: {
        exchangeCode: async () => ({ access_token: "" }),
        refresh: async () => {
          throw new OAuthError("HTTP 400 — invalid_grant", "invalid_grant");
        },
        revoke: async () => true,
      },
      clientId: CLIENT_ENV.GSC_CLIENT_ID,
      requiredScopes: [SCOPE_READONLY],
    });
    const h = await connect(CLIENT_ENV, { tokenProvider: provider });
    const res = await h.call("gsc_list_sites");
    expect(res.isToolError).toBe(true);
    expect(String(res.error)).toContain("7 days");
    expect(String(res.remedy)).toContain("gsc_auth_login");
  });
});

describe("retry policy", () => {
  it("retries the read-only search analytics POST on a 5xx", async () => {
    let n = 0;
    const h = await connect(CLIENT_ENV, {
      routes: [
        on("POST", QUERY_PATH, () => {
          n += 1;
          return n === 1 ? new Response("oops", { status: 503 }) : jsonResponse({ rows: [] });
        }),
      ],
    });
    const res = await h.call("gsc_query_search_analytics", { site: "example.com" });
    expect(res.isToolError).toBe(false);
    expect(n).toBe(2);
  });

  it("refreshes an expired access token once on a 401, then gives up", async () => {
    let refreshes = 0;
    const provider = oauthTokenProvider({
      store: createMemoryTokenStore({
        version: TOKEN_FILE_VERSION,
        clientId: CLIENT_ENV.GSC_CLIENT_ID,
        scopes: [SCOPE_READONLY],
        accessToken: "stale",
        refreshToken: "rt",
        expiresAt: Date.now() + 3_600_000,
        obtainedAt: 0,
      }),
      oauth: {
        exchangeCode: async () => ({ access_token: "" }),
        refresh: async () => {
          refreshes += 1;
          return { access_token: `fresh${refreshes}`, expires_in: 3600 };
        },
        revoke: async () => true,
      },
      clientId: CLIENT_ENV.GSC_CLIENT_ID,
      requiredScopes: [SCOPE_READONLY],
    });
    const h = await connect(CLIENT_ENV, {
      tokenProvider: provider,
      routes: [
        on("GET", "/webmasters/v3/sites", (c) =>
          c.headers.authorization === "Bearer fresh1"
            ? jsonResponse({ siteEntry: [] })
            : googleError(401, "authError"),
        ),
      ],
    });
    const res = await h.call("gsc_list_sites");
    expect(res.isToolError).toBe(false);
    expect(refreshes).toBe(1);
    expect(h.calls.map((c) => c.headers.authorization)).toEqual(["Bearer stale", "Bearer fresh1"]);
  });

  it("does not retry a non-read-only POST on a 5xx, which may have committed", async () => {
    let n = 0;
    const h = await connect(WRITE_ENV, {
      routes: [
        on("POST", "/webmasters/v3/sites/x", () => {
          n += 1;
          return new Response("oops", { status: 500 });
        }),
      ],
    });
    const res = await h.call("gsc_request", { method: "POST", path: "/webmasters/v3/sites/x" });
    expect(res.isToolError).toBe(true);
    expect(n).toBe(1);
  });

  it("still retries a 429 outside search analytics", async () => {
    let n = 0;
    const h = await connect(CLIENT_ENV, {
      routes: [
        on("GET", SITEMAPS, () => {
          n += 1;
          return n === 1 ? googleError(429, "rateLimitExceeded") : jsonResponse({ sitemap: [] });
        }),
      ],
    });
    const res = await h.call("gsc_list_sitemaps", { site: "sc-domain:example.com" });
    expect(res.isToolError).toBe(false);
    expect(n).toBe(2);
  });

  it("retries an idempotent sitemap submit (PUT) on a 5xx", async () => {
    let n = 0;
    const h = await connect(WRITE_ENV, {
      routes: [
        (c) => {
          if (c.method !== "PUT") return undefined;
          n += 1;
          return n === 1
            ? new Response("oops", { status: 502 })
            : new Response(null, { status: 204 });
        },
      ],
    });
    const res = await h.call("gsc_submit_sitemap", {
      site: "sc-domain:example.com",
      sitemap_url: "https://www.example.com/sitemap.xml",
    });
    expect(res.isToolError).toBe(false);
    expect(res.submitted).toBe("https://www.example.com/sitemap.xml");
    expect(n).toBe(2);
    expect(h.apiCalls()[0]?.url.pathname).toBe(
      "/webmasters/v3/sites/sc-domain%3Aexample.com/sitemaps/https%3A%2F%2Fwww.example.com%2Fsitemap.xml",
    );
  });

  it("treats a 404 on a retried DELETE as the delete having happened", async () => {
    let n = 0;
    const h = await connect(WRITE_ENV, {
      routes: [
        (c) => {
          if (c.method !== "DELETE") return undefined;
          n += 1;
          return n === 1 ? new Response("oops", { status: 503 }) : googleError(404, "notFound");
        },
      ],
    });
    const res = await h.call("gsc_delete_sitemap", {
      site: "sc-domain:example.com",
      sitemap_url: "https://www.example.com/sitemap.xml",
      confirm: true,
    });
    expect(res.isToolError).toBe(false);
    expect(res.deleted).toBe("https://www.example.com/sitemap.xml");
  });

  it("fails at once instead of honouring a Retry-After longer than 30s (review 2026-11-18)", async () => {
    let n = 0;
    const h = await connect(CLIENT_ENV, {
      routes: [
        on("GET", SITEMAPS, () => {
          n += 1;
          return new Response("busy", { status: 503, headers: { "Retry-After": "3600" } });
        }),
      ],
    });
    const res = await h.call("gsc_list_sitemaps", { site: "sc-domain:example.com" });
    expect(res.isToolError).toBe(true);
    expect(String(res.remedy)).toContain("3600s");
    expect(n).toBe(1);
  });

  it("does not report a delete when the 404 follows a rate limit, not a 5xx", async () => {
    let n = 0;
    const h = await connect(WRITE_ENV, {
      routes: [
        (c) => {
          if (c.method !== "DELETE") return undefined;
          n += 1;
          return n === 1 ? googleError(429, "rateLimitExceeded") : googleError(404, "notFound");
        },
      ],
    });
    const res = await h.call("gsc_delete_sitemap", {
      site: "sc-domain:example.com",
      sitemap_url: "https://www.example.com/never.xml",
      confirm: true,
    });
    expect(res.isToolError).toBe(true);
    expect(res.status).toBe(404);
  });
});

const refreshStore = () =>
  createMemoryTokenStore({
    version: TOKEN_FILE_VERSION,
    clientId: CLIENT_ENV.GSC_CLIENT_ID,
    scopes: [SCOPE_READONLY],
    refreshToken: "rt-A",
    expiresAt: 0,
    obtainedAt: 0,
    email: "a@example.com",
  });

describe("token refresh vs. a concurrent login or logout (review 2026-11-18)", () => {
  it("does not write account A back over account B logged in meanwhile", async () => {
    const s = refreshStore();
    const provider = oauthTokenProvider({
      store: s,
      oauth: {
        exchangeCode: async () => ({ access_token: "" }),
        refresh: async () => {
          // Another window logs in as B while this refresh is in flight.
          s.write({ ...(s.read() as StoredTokens), refreshToken: "rt-B", email: "b@example.com" });
          return { access_token: "fresh-A", expires_in: 3600 };
        },
        revoke: async () => true,
      },
      clientId: CLIENT_ENV.GSC_CLIENT_ID,
      requiredScopes: [SCOPE_READONLY],
    });
    expect(await provider.getToken()).toBe("fresh-A");
    expect(s.read()).toMatchObject({ refreshToken: "rt-B", email: "b@example.com" });
  });

  it("does not resurrect a login cleared by a logout during the refresh", async () => {
    const s = refreshStore();
    const provider = oauthTokenProvider({
      store: s,
      oauth: {
        exchangeCode: async () => ({ access_token: "" }),
        refresh: async () => {
          s.clear();
          return { access_token: "fresh-A", expires_in: 3600 };
        },
        revoke: async () => true,
      },
      clientId: CLIENT_ENV.GSC_CLIENT_ID,
      requiredScopes: [SCOPE_READONLY],
    });
    await provider.getToken();
    expect(s.read()).toBeUndefined();
  });
});
