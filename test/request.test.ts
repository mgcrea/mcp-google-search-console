import { describe, expect, it } from "vitest";

import { PreconditionError } from "#/client/errors";
import { assertSafePath } from "#/tools/request";
import { CLIENT_ENV, connect, jsonResponse, on, WRITE_ENV } from "#test/helpers";

describe("assertSafePath", () => {
  it("accepts the two API roots, with an encoded property segment", () => {
    for (const path of [
      "/webmasters/v3/sites",
      "/webmasters/v3/sites/sc-domain%3Aexample.com",
      "/webmasters/v3/sites/https%3A%2F%2Fwww.example.com%2F/sitemaps",
      "/v1/urlInspection/index:inspect",
    ]) {
      expect(() => assertSafePath(path), path).not.toThrow();
    }
  });

  it("refuses traversal, encoded or not, and anything off the two roots", () => {
    for (const path of [
      "https://evil.example/webmasters/v3/sites",
      "//evil.example/webmasters/v3/sites",
      "/webmasters/v3/../../oauth2/v3/userinfo",
      "/webmasters/v3/%2e%2e/%2e%2e/oauth2/v3/userinfo",
      "/webmasters/v3/.%2E/.%2e/oauth2/v3/userinfo",
      "/webmasters/v3/%252e%252e/oauth2",
      "/webmasters/v3/sites/..",
      "/webmasters/v3/sites/./x",
      "/webmasters/v3\\..\\oauth2",
      "/webmasters/v3/%5c..%5coauth2",
      "/webmasters/v3/sites%00",
      "/webmasters/v3/sites?key=x",
      "/webmasters/v3/sites#x",
      "/webmasters/v3/sites/https://www.example.com/",
      "/webmasters/v2/sites",
      "/v1/sites",
      "/oauth2/v3/userinfo",
      "webmasters/v3/sites",
      "/webmasters/v3/%E0%A4%A",
    ]) {
      expect(() => assertSafePath(path), path).toThrow(PreconditionError);
    }
  });
});

describe("gsc_request", () => {
  it("sends a GET under the account stamp", async () => {
    const h = await connect(CLIENT_ENV, {
      routes: [
        on("GET", "/webmasters/v3/sites/sc-domain%3Aexample.com", () =>
          jsonResponse({ siteUrl: "sc-domain:example.com", permissionLevel: "siteOwner" }),
        ),
      ],
    });
    const res = await h.call("gsc_request", {
      path: "/webmasters/v3/sites/sc-domain%3Aexample.com",
    });
    expect(res.isToolError).toBe(false);
    expect(res.account).toBe("owner@example.com");
    expect(res.response).toMatchObject({ permissionLevel: "siteOwner" });
  });

  it("sends nothing for a refused path", async () => {
    const h = await connect(CLIENT_ENV);
    const res = await h.call("gsc_request", {
      path: "/webmasters/v3/%2e%2e/%2e%2e/oauth2/v3/userinfo",
    });
    expect(res.isToolError).toBe(true);
    expect(res.remedy).toBeDefined();
    expect(h.calls).toHaveLength(0);
  });

  it("refuses a body on GET before sending anything", async () => {
    const h = await connect(CLIENT_ENV);
    const res = await h.call("gsc_request", { path: "/webmasters/v3/sites", body: { a: 1 } });
    expect(res.isToolError).toBe(true);
    expect(String(res.error)).toContain("body");
    expect(h.calls).toHaveLength(0);
  });

  it("rejects POST at the schema layer when writes are off", async () => {
    const h = await connect(CLIENT_ENV);
    const res = await h.call("gsc_request", { method: "POST", path: "/webmasters/v3/sites/x" });
    expect(res.isToolError).toBe(true);
    expect(h.calls).toHaveLength(0);
  });

  it("requires confirm for DELETE when writes are on", async () => {
    const h = await connect(WRITE_ENV);
    const res = await h.call("gsc_request", {
      method: "DELETE",
      path: "/webmasters/v3/sites/sc-domain%3Aexample.com",
    });
    expect(res.isToolError).toBe(true);
    expect(String(res.error)).toContain("confirm");
    expect(h.calls).toHaveLength(0);
  });
});

describe("gsc_request never adds or removes a property", () => {
  it("refuses PUT and DELETE on the sites collection and items, even with writes on", async () => {
    const h = await connect(WRITE_ENV);
    for (const [method, path] of [
      ["PUT", "/webmasters/v3/sites/sc-domain%3Aexample.com"],
      ["DELETE", "/webmasters/v3/sites/https%3A%2F%2Fwww.example.com%2F"],
      ["PUT", "/webmasters/v3/sites/sc-domain%3Anew.dev/"],
      ["DELETE", "/webmasters/v3/sites"],
    ] as const) {
      const res = await h.call("gsc_request", { method, path, confirm: true });
      expect(res.isToolError, `${method} ${path}`).toBe(true);
      expect(String(res.error), path).toContain("property");
    }
    expect(h.calls).toHaveLength(0);
  });

  it("still allows sitemap writes through it", async () => {
    const path =
      "/webmasters/v3/sites/sc-domain%3Aexample.com/sitemaps/https%3A%2F%2Fwww.example.com%2Fsitemap.xml";
    const h = await connect(WRITE_ENV, {
      routes: [
        on("PUT", path, () => new Response(null, { status: 204 })),
        on("DELETE", path, () => new Response(null, { status: 204 })),
      ],
    });
    expect((await h.call("gsc_request", { method: "PUT", path })).isToolError).toBe(false);
    expect(
      (await h.call("gsc_request", { method: "DELETE", path, confirm: true })).isToolError,
    ).toBe(false);
    expect(h.calls.map((c) => c.method)).toEqual(["PUT", "DELETE"]);
  });

  it("still allows GET on a property", async () => {
    const h = await connect(WRITE_ENV, {
      routes: [on("GET", "/webmasters/v3/sites/sc-domain%3Aexample.com", () => jsonResponse({}))],
    });
    const res = await h.call("gsc_request", {
      path: "/webmasters/v3/sites/sc-domain%3Aexample.com",
    });
    expect(res.isToolError).toBe(false);
  });
});

describe("write gating", () => {
  it("gsc_delete_sitemap cannot be called without confirm: true", async () => {
    const h = await connect(WRITE_ENV);
    const res = await h.call("gsc_delete_sitemap", {
      site: "example.com",
      sitemap_url: "https://www.example.com/sitemap.xml",
    });
    expect(res.isToolError).toBe(true);
    expect(h.calls).toHaveLength(0);
  });

  it("the sitemap write tools do not exist with writes off", async () => {
    const h = await connect(CLIENT_ENV);
    const res = await h.call("gsc_submit_sitemap", {
      site: "example.com",
      sitemap_url: "https://www.example.com/sitemap.xml",
    });
    expect(res.isToolError).toBe(true);
    expect(h.calls).toHaveLength(0);
  });
});

describe("sitemaps", () => {
  it("shapes a sitemap and drops the deprecated indexed count", async () => {
    const h = await connect(CLIENT_ENV, {
      routes: [
        on("GET", "/webmasters/v3/sites/sc-domain%3Aexample.com/sitemaps", (c) => {
          expect(c.url.searchParams.get("sitemapIndex")).toBe("https://www.example.com/index.xml");
          return jsonResponse({
            sitemap: [
              {
                path: "https://www.example.com/s1.xml",
                lastSubmitted: "2026-11-01T00:00:00Z",
                lastDownloaded: "2026-11-17T00:00:00Z",
                isPending: false,
                isSitemapsIndex: false,
                type: "sitemap",
                warnings: "2",
                errors: "0",
                contents: [{ type: "web", submitted: "120", indexed: "0" }],
              },
            ],
          });
        }),
      ],
    });
    const res = await h.call("gsc_list_sitemaps", {
      site: "example.com",
      sitemap_index: "https://www.example.com/index.xml",
    });
    expect(res.sitemaps).toEqual([
      {
        path: "https://www.example.com/s1.xml",
        type: "sitemap",
        last_submitted: "2026-11-01T00:00:00Z",
        last_downloaded: "2026-11-17T00:00:00Z",
        is_pending: false,
        is_sitemaps_index: false,
        warnings: 2,
        errors: 0,
        contents: [{ type: "web", submitted: 120 }],
      },
    ]);
  });

  it("gets one sitemap by its encoded feedpath", async () => {
    const h = await connect(CLIENT_ENV, {
      routes: [
        on(
          "GET",
          "/webmasters/v3/sites/https%3A%2F%2Fwww.example.com%2F/sitemaps/https%3A%2F%2Fwww.example.com%2Fsitemap.xml",
          () => jsonResponse({ path: "https://www.example.com/sitemap.xml", isPending: true }),
        ),
      ],
    });
    const res = await h.call("gsc_get_sitemap", {
      site: "https://www.example.com/",
      sitemap_url: "https://www.example.com/sitemap.xml",
    });
    expect(res.isToolError).toBe(false);
    expect(res.sitemap).toMatchObject({ is_pending: true, warnings: 0, errors: 0 });
  });
});
