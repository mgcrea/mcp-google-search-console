import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { oauthTokenProvider, staleness } from "#/client/auth";
import { buildAuthorizeUrl, createOAuthClient, emailFromIdToken, startLogin } from "#/client/oauth";
import { createFileTokenStore, createMemoryTokenStore, TOKEN_FILE_VERSION } from "#/client/tokens";
import { loadConfig, requestedScopes, SCOPE_MANAGE, SCOPE_READONLY } from "#/config";
import {
  ABSENT_CONFIG,
  CLIENT_ENV,
  connect,
  jsonResponse,
  routedFetch,
  SITES,
} from "#test/helpers";

const dir = () => mkdtempSync(join(tmpdir(), "mcp-gsc-config-"));

/** An unsigned id_token: the payload is all this server reads. */
const idToken = (claims: Record<string, unknown>): string =>
  `${Buffer.from('{"alg":"none"}').toString("base64url")}.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.sig`;

describe("config", () => {
  it("never throws on missing credentials", () => {
    expect(() => loadConfig({}, ABSENT_CONFIG)).not.toThrow();
  });

  it("merges environment over file per field", () => {
    const path = join(dir(), "config.json");
    writeFileSync(
      path,
      JSON.stringify({ clientId: "file-id", clientSecret: "file-secret", allowWrites: true }),
      { mode: 0o600 },
    );
    const config = loadConfig({ GSC_CLIENT_ID: "env-id", GSC_ALLOW_WRITES: "0" }, path);
    expect(config.clientId).toBe("env-id");
    expect(config.clientSecret).toBe("file-secret");
    expect(config.allowWrites).toBe(false);
  });

  it("reports an unknown key in the file and ignores the whole file, without throwing", () => {
    const path = join(dir(), "config.json");
    writeFileSync(
      path,
      JSON.stringify({ clientID: "typo", clientSecret: "s", allowWrites: true }),
      {
        mode: 0o600,
      },
    );
    const config = loadConfig({}, path);
    expect(config.issues.join(" ")).toMatch(/clientID/);
    // Ignored whole: the valid-looking keys beside the typo are not half-applied.
    expect(config.clientSecret).toBeUndefined();
    expect(config.allowWrites).toBe(false);
  });

  it("clamps out-of-range tuning values and reports them, instead of exiting", () => {
    const config = loadConfig({ GSC_MAX_RETRIES: "20", GSC_TIMEOUT_MS: "5" }, ABSENT_CONFIG);
    expect(config.maxRetries).toBe(10);
    expect(config.timeoutMs).toBe(1000);
    expect(config.issues).toEqual([
      "GSC_MAX_RETRIES=20 is outside 0-10; using 10.",
      "GSC_TIMEOUT_MS=5 is outside 1000-600000; using 1000.",
    ]);
  });

  it("defaults a non-numeric tuning value and a non-boolean flag, and says so", () => {
    const config = loadConfig(
      { GSC_MAX_RETRIES: "lots", GSC_TIMEOUT_MS: "1.5", GSC_ALLOW_WRITES: "ture" },
      ABSENT_CONFIG,
    );
    expect(config).toMatchObject({ maxRetries: 3, timeoutMs: 30_000, allowWrites: false });
    expect(config.issues).toHaveLength(3);
    expect(config.issues.join(" ")).toContain('GSC_ALLOW_WRITES="ture"');
  });

  it("clamps a config-file tuning value too, naming the file key", () => {
    const path = join(dir(), "config.json");
    writeFileSync(path, JSON.stringify({ maxRetries: -1 }), { mode: 0o600 });
    const config = loadConfig({}, path);
    expect(config.maxRetries).toBe(0);
    expect(config.issues[0]).toContain("maxRetries (config file)");
  });

  it("has no issues for a clean configuration", () => {
    expect(loadConfig(CLIENT_ENV, ABSENT_CONFIG).issues).toEqual([]);
  });

  it("keeps the token under ~/.config/google-search-console", () => {
    const config = loadConfig({ XDG_CONFIG_HOME: "/x" }, ABSENT_CONFIG);
    expect(config.tokenFile).toBe("/x/google-search-console/tokens.json");
  });

  it("asks for the read-only scope plus identity, or the full scope with writes", () => {
    expect(requestedScopes(loadConfig(CLIENT_ENV, ABSENT_CONFIG))).toEqual([
      SCOPE_READONLY,
      "openid",
      "email",
    ]);
    expect(
      requestedScopes(loadConfig({ ...CLIENT_ENV, GSC_ALLOW_WRITES: "1" }, ABSENT_CONFIG))[0],
    ).toBe(SCOPE_MANAGE);
  });
});

describe("authorize URL", () => {
  it("asks for offline access with forced consent and PKCE S256", () => {
    const url = new URL(
      buildAuthorizeUrl({
        clientId: "cid",
        redirectUri: "http://127.0.0.1:5555",
        scopes: [SCOPE_MANAGE, "openid", "email"],
        state: "s",
        challenge: "c",
      }),
    );
    expect(url.origin).toBe("https://accounts.google.com");
    // Without both, a second login comes back with no refresh token.
    expect(url.searchParams.get("access_type")).toBe("offline");
    expect(url.searchParams.get("prompt")).toBe("consent");
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("scope")).toBe(`${SCOPE_MANAGE} openid email`);
  });

  it("listens on an ephemeral loopback port", async () => {
    const config = loadConfig(CLIENT_ENV, ABSENT_CONFIG);
    const { fetch } = routedFetch([]);
    const login = await startLogin({
      config,
      store: createMemoryTokenStore(undefined),
      oauth: createOAuthClient(config, fetch),
      timeoutMs: 1000,
    });
    login.cancel();
    expect(new URL(login.authorizeUrl).searchParams.get("scope")).toBe(
      `${SCOPE_READONLY} openid email`,
    );
    expect(login.redirectUri).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    await expect(login.done).rejects.toThrow(/cancelled/);
  });
});

describe("id_token email", () => {
  it("reads a verified email claim and ignores anything else", () => {
    expect(emailFromIdToken(idToken({ email: "a@b.c", email_verified: true }))).toBe("a@b.c");
    expect(emailFromIdToken(idToken({ email: "a@b.c", email_verified: false }))).toBeUndefined();
    expect(emailFromIdToken("garbage")).toBeUndefined();
    expect(emailFromIdToken(undefined)).toBeUndefined();
  });
});

describe("the loopback login", () => {
  it("exchanges the code, stores the email from the id_token, and persists mode 600", async () => {
    const config = loadConfig(CLIENT_ENV, ABSENT_CONFIG);
    const path = join(mkdtempSync(join(tmpdir(), "mcp-gsc-tokens-")), "tokens.json");
    const store = createFileTokenStore(path);
    const { fetch, calls } = routedFetch([
      (c) =>
        c.url.toString() === "https://oauth2.googleapis.com/token"
          ? jsonResponse({
              access_token: "at",
              refresh_token: "rt",
              expires_in: 3599,
              scope: `${SCOPE_READONLY} openid https://www.googleapis.com/auth/userinfo.email`,
              id_token: idToken({ email: "seo@example.com", email_verified: true }),
            })
          : undefined,
    ]);
    const login = await startLogin({
      config,
      store,
      oauth: createOAuthClient(config, fetch),
      timeoutMs: 5000,
    });
    const state = new URL(login.authorizeUrl).searchParams.get("state") ?? "";

    // A forged callback without this login's state must not cancel it.
    const forged = await globalThis.fetch(`${login.redirectUri}/?error=access_denied&state=nope`);
    expect(forged.status).toBe(400);

    const ok = await globalThis.fetch(`${login.redirectUri}/?code=the-code&state=${state}`);
    expect(ok.status).toBe(200);
    const tokens = await login.done;

    expect(tokens).toMatchObject({ refreshToken: "rt", email: "seo@example.com" });
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(path, "utf8")).email).toBe("seo@example.com");
    const form = new URLSearchParams(String(calls[0]?.body));
    expect(form.get("code")).toBe("the-code");
    expect(form.get("code_verifier")).toHaveLength(43);
    expect(form.get("redirect_uri")).toBe(login.redirectUri);
    expect(form.get("client_secret")).toBe("test-secret");
  });
});

const seed = (over: Record<string, unknown> = {}) =>
  createMemoryTokenStore({
    version: TOKEN_FILE_VERSION,
    clientId: CLIENT_ENV.GSC_CLIENT_ID,
    scopes: [SCOPE_READONLY],
    refreshToken: "rt",
    expiresAt: 0,
    obtainedAt: 0,
    ...over,
  });

describe("the token provider", () => {
  it("refreshes once for concurrent callers, keeps the refresh token and the email", async () => {
    let refreshes = 0;
    const store = seed({ email: "kept@example.com" });
    const provider = oauthTokenProvider({
      store,
      oauth: {
        exchangeCode: async () => ({ access_token: "" }),
        refresh: async () => {
          refreshes += 1;
          return { access_token: "fresh", expires_in: 3600 };
        },
        revoke: async () => true,
      },
      clientId: CLIENT_ENV.GSC_CLIENT_ID,
      requiredScopes: [SCOPE_READONLY],
    });
    const tokens = await Promise.all([
      provider.getToken(),
      provider.getToken(),
      provider.getToken(),
    ]);
    expect(tokens).toEqual(["fresh", "fresh", "fresh"]);
    expect(refreshes).toBe(1);
    // Google does not rotate refresh tokens; the original must survive.
    expect(store.read()).toMatchObject({ refreshToken: "rt", email: "kept@example.com" });
  });

  it("learns the email from a refresh's id_token (GSC_REFRESH_TOKEN starts without one)", async () => {
    const store = seed();
    const provider = oauthTokenProvider({
      store,
      oauth: {
        exchangeCode: async () => ({ access_token: "" }),
        refresh: async () => ({
          access_token: "fresh",
          id_token: idToken({ email: "env@example.com", email_verified: true }),
        }),
        revoke: async () => true,
      },
      clientId: CLIENT_ENV.GSC_CLIENT_ID,
      requiredScopes: [SCOPE_READONLY],
    });
    await provider.getToken();
    expect(provider.describe()).toMatchObject({ signedIn: true, email: "env@example.com" });
  });

  it("treats a read-only login as stale once writes are enabled, but not a missing email scope", () => {
    const tokens = seed().read();
    expect(staleness(tokens, CLIENT_ENV.GSC_CLIENT_ID, [SCOPE_MANAGE])).toContain("scope");
    expect(
      staleness({ ...tokens!, scopes: [SCOPE_MANAGE] }, CLIENT_ENV.GSC_CLIENT_ID, [SCOPE_READONLY]),
    ).toBeUndefined();
    // Identity scopes are not required: a login without them still reads data.
    expect(staleness(tokens, CLIENT_ENV.GSC_CLIENT_ID, [SCOPE_READONLY])).toBeUndefined();
  });

  it("says when the stored login belongs to another OAuth client", () => {
    expect(
      staleness(seed().read(), "other.apps.googleusercontent.com", [SCOPE_READONLY]),
    ).toContain("GSC_CLIENT_ID");
  });
});

describe("through the real provider chain", () => {
  it("a read-only login with writes now on reports the missing scope in auth_status", async () => {
    const h = await connect(
      { ...CLIENT_ENV, GSC_ALLOW_WRITES: "1" },
      { realAuth: true, tokenStore: seed({ accessToken: "a", expiresAt: Date.now() + 3_600_000 }) },
    );
    const res = await h.call("gsc_auth_status");
    expect(res.signedIn).toBe(false);
    expect(String(res.reason)).toContain("writes were probably enabled");
    expect(res.next_step).toContain("gsc_auth_login");
  });

  it("logout revokes at Google and forgets the account", async () => {
    const revoked: string[] = [];
    const store = seed({ accessToken: "a", expiresAt: Date.now() + 3_600_000, email: "x@y.z" });
    const h = await connect(CLIENT_ENV, {
      realAuth: true,
      tokenStore: store,
      routes: [
        (c) => {
          if (c.url.toString() !== "https://oauth2.googleapis.com/revoke") return undefined;
          revoked.push(new URLSearchParams(String(c.body)).get("token") ?? "");
          return new Response(null, { status: 200 });
        },
      ],
    });
    expect((await h.call("gsc_auth_status")).properties).toEqual({ count: SITES.length });
    const res = await h.call("gsc_auth_logout");
    expect(res).toMatchObject({ signedIn: false, signedOut: true, revoked_at_google: true });
    expect(revoked).toEqual(["rt"]);
    expect(store.read()).toBeUndefined();
    const after = await h.call("gsc_list_sites");
    expect(after.isToolError).toBe(true);
    expect(after.remedy).toContain("gsc_auth_login");
  });
});

describe("login cancellation (mcp-youtube 2026-11-10 review)", () => {
  it("revokes instead of storing when the login is cancelled during the code exchange", async () => {
    const config = loadConfig(CLIENT_ENV, ABSENT_CONFIG);
    const store = createMemoryTokenStore(undefined);
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const revoked: string[] = [];
    const { fetch } = routedFetch([
      async (c) => {
        if (c.url.toString() === "https://oauth2.googleapis.com/token") {
          await gate;
          return jsonResponse({ access_token: "at", refresh_token: "rt", expires_in: 3599 });
        }
        if (c.url.toString() === "https://oauth2.googleapis.com/revoke") {
          revoked.push(new URLSearchParams(String(c.body)).get("token") ?? "");
          return new Response(null, { status: 200 });
        }
        return undefined;
      },
    ]);
    const login = await startLogin({
      config,
      store,
      oauth: createOAuthClient(config, fetch),
      timeoutMs: 5000,
    });
    const state = new URL(login.authorizeUrl).searchParams.get("state") ?? "";
    await globalThis.fetch(`${login.redirectUri}/?code=c&state=${state}`);
    login.cancel(); // logout arrives while the exchange is in flight
    release();
    await expect(login.done).rejects.toThrow(/revoked/);
    expect(store.read()).toBeUndefined();
    expect(revoked).toEqual(["rt"]);
  });

  it("two overlapping logins leave exactly one listening (review 2026-11-18)", async () => {
    const h = await connect(CLIENT_ENV, {
      realAuth: true,
      tokenStore: createMemoryTokenStore(undefined),
    });
    const [first, second] = await Promise.all([
      h.call("gsc_auth_login", { open: false }),
      h.call("gsc_auth_login", { open: false }),
    ]);
    const outcomes = [first, second];
    expect(outcomes.filter((r) => r.pending === true)).toHaveLength(1);
    expect(
      outcomes.filter((r) => r.isToolError === true && String(r.error).includes("superseded")),
    ).toHaveLength(1);
    const status = await h.call("gsc_auth_status");
    const live = outcomes.find((r) => r.pending === true);
    expect((status.pending_login as { authorize_url: string }).authorize_url).toBe(
      live?.authorize_url,
    );
    await h.call("gsc_auth_logout");
  });
});
