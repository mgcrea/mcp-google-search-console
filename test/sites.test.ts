import { describe, expect, it } from "vitest";

import { PreconditionError } from "#/client/errors";
import { resolveSite, urlInProperty, type SiteEntry } from "#/sites/resolve";
import { CLIENT_ENV, connect, jsonResponse, on, SITES } from "#test/helpers";

const site = (siteUrl: string): SiteEntry => ({ siteUrl, permissionLevel: "siteOwner" });

const resolve = (input: string, sites: SiteEntry[] = SITES) => resolveSite(input, sites);

const thrown = (fn: () => unknown): PreconditionError => {
  try {
    fn();
  } catch (err) {
    if (err instanceof PreconditionError) return err;
    throw err;
  }
  throw new Error("expected a PreconditionError");
};

describe("resolveSite", () => {
  it("takes an exact property id verbatim, with no note", () => {
    expect(resolve("sc-domain:example.com")).toEqual({
      siteUrl: "sc-domain:example.com",
      permissionLevel: "siteOwner",
      kind: "domain",
    });
    expect(resolve("http://www.example.com/")).toMatchObject({
      siteUrl: "http://www.example.com/",
      kind: "url-prefix",
    });
    expect(resolve("http://www.example.com/").note).toBeUndefined();
  });

  it("matches a domain property id case-insensitively", () => {
    expect(resolve("SC-DOMAIN:Example.COM").siteUrl).toBe("sc-domain:example.com");
  });

  it("adds the trailing slash a URL-prefix property id needs", () => {
    const r = resolve("https://www.example.com");
    expect(r.siteUrl).toBe("https://www.example.com/");
    expect(r.note).toContain("trailing slash");
  });

  it("lower-cases the host of a URL-prefix input but keeps the scheme distinct", () => {
    expect(resolve("HTTPS://WWW.Example.com").siteUrl).toBe("https://www.example.com/");
    expect(resolve("http://www.example.com").siteUrl).toBe("http://www.example.com/");
  });

  it("matches a URL-prefix property with a path", () => {
    const sites = [site("https://example.org/blog/")];
    expect(resolveSite("https://example.org/blog", sites).siteUrl).toBe(
      "https://example.org/blog/",
    );
  });

  it("prefers the domain property for a bare domain, and says the URL-prefix ones exist", () => {
    const sites = [site("sc-domain:example.com"), site("https://example.com/")];
    const r = resolveSite("example.com", sites);
    expect(r.siteUrl).toBe("sc-domain:example.com");
    expect(r.note).toContain("https://example.com/");
  });

  it("resolves a bare www host to its URL-prefix property, https first", () => {
    const r = resolve("www.example.com");
    expect(r.siteUrl).toBe("https://www.example.com/");
    expect(r.note).toContain("http://www.example.com/");
  });

  it("ignores a trailing slash or path on a bare host", () => {
    expect(resolve("blog.other.org/").siteUrl).toBe("https://blog.other.org/");
  });

  it("falls back to the covering domain property for a bare subdomain", () => {
    const r = resolve("shop.example.com");
    expect(r.siteUrl).toBe("sc-domain:example.com");
    expect(r.note).toContain("every other subdomain");
  });

  it("picks the closest covering domain property", () => {
    const sites = [site("sc-domain:example.com"), site("sc-domain:eu.example.com")];
    expect(resolveSite("shop.eu.example.com", sites).siteUrl).toBe("sc-domain:eu.example.com");
  });

  it("toggles www for a bare host as a last resort, and says so", () => {
    const sites = [site("https://www.acme.io/")];
    const r = resolveSite("acme.io", sites);
    expect(r.siteUrl).toBe("https://www.acme.io/");
    expect(r.note).toContain("www");
  });

  it("never widens a URL with a scheme to a domain property, but names it in the error", () => {
    const err = thrown(() => resolve("https://shop.example.com/"));
    expect(err.message).toContain("sc-domain:example.com");
    expect(err.details?.accessible_properties).toEqual(SITES.map((s) => s.siteUrl));
  });

  it("points at the sibling property when only the scheme or www differs", () => {
    const sites = [site("https://www.acme.io/")];
    const err = thrown(() => resolveSite("http://acme.io/", sites));
    expect(err.message).toContain("https://www.acme.io/");
  });

  it("does not match a URL-prefix property that only shares a prefix of the path", () => {
    const sites = [site("https://example.org/blog/")];
    expect(() => resolveSite("https://example.org/", sites)).toThrow(PreconditionError);
  });

  it("refuses an unknown property, listing the accessible ones", () => {
    const err = thrown(() => resolve("nothere.com"));
    expect(err.message).toContain('"nothere.com"');
    expect(err.remedy).toContain("gsc_list_sites");
  });

  it("says plainly when the account has no properties at all", () => {
    const err = thrown(() => resolveSite("example.com", []));
    expect(err.remedy).toContain("no Search Console properties");
  });

  it("drops a port before matching a domain property (review 2026-11-18)", () => {
    expect(resolve("blog.example.com:8443").siteUrl).toBe("sc-domain:example.com");
    const err = thrown(() => resolve("https://shop.example.com:8443/"));
    expect(err.message).toContain("sc-domain:example.com");
  });

  it("matches a unicode host against a punycode property, bare or with a scheme", () => {
    const sites = [site("sc-domain:xn--bcher-kva.de"), site("https://www.xn--bcher-kva.de/")];
    expect(resolveSite("bücher.de", sites).siteUrl).toBe("sc-domain:xn--bcher-kva.de");
    expect(resolveSite("https://www.bücher.de", sites).siteUrl).toBe(
      "https://www.xn--bcher-kva.de/",
    );
  });

  it("refuses a bare host carrying credentials", () => {
    expect(() => resolve("user:pw@example.com")).toThrow(PreconditionError);
  });

  it("refuses non-http schemes and junk", () => {
    expect(() => resolve("ftp://www.example.com/")).toThrow(PreconditionError);
    expect(() => resolve("not a site")).toThrow(PreconditionError);
    expect(() => resolve("   ")).toThrow(PreconditionError);
    expect(() => resolve("sc-domain:nothere.com")).toThrow(PreconditionError);
  });
});

describe("urlInProperty", () => {
  it("accepts the domain and its subdomains for a domain property, on either scheme", () => {
    expect(urlInProperty("https://example.com/a", "sc-domain:example.com")).toBe(true);
    expect(urlInProperty("http://shop.example.com/a", "sc-domain:example.com")).toBe(true);
    expect(urlInProperty("https://notexample.com/a", "sc-domain:example.com")).toBe(false);
    expect(urlInProperty("https://example.com.evil.io/", "sc-domain:example.com")).toBe(false);
  });

  it("requires the exact scheme, host and path prefix for a URL-prefix property", () => {
    expect(urlInProperty("https://www.example.com/x", "https://www.example.com/")).toBe(true);
    expect(urlInProperty("https://www.example.com", "https://www.example.com/")).toBe(true);
    expect(urlInProperty("http://www.example.com/x", "https://www.example.com/")).toBe(false);
    expect(urlInProperty("https://example.com/x", "https://www.example.com/")).toBe(false);
    expect(urlInProperty("https://example.org/blogger", "https://example.org/blog/")).toBe(false);
    expect(urlInProperty("https://example.org/blog", "https://example.org/blog/")).toBe(true);
  });
});

describe("the property list cache", () => {
  it("lists sites once for several calls", async () => {
    const h = await connect(CLIENT_ENV, {
      routes: [
        (c) => (c.url.pathname.endsWith("/sitemaps") ? jsonResponse({ sitemap: [] }) : undefined),
      ],
    });
    await h.call("gsc_list_sitemaps", { site: "sc-domain:example.com" });
    await h.call("gsc_list_sitemaps", { site: "https://www.example.com/" });
    expect(h.calls.filter((c) => c.url.pathname === "/webmasters/v3/sites")).toHaveLength(1);
  });

  it("refetches once on a miss, so a property added since is found", async () => {
    let lists = 0;
    const h = await connect(CLIENT_ENV, {
      routes: [
        on("GET", "/webmasters/v3/sites", () => {
          lists += 1;
          return jsonResponse({
            siteEntry: lists === 1 ? SITES : [...SITES, site("sc-domain:new.dev")],
          });
        }),
        (c) => (c.url.pathname.endsWith("/sitemaps") ? jsonResponse({ sitemap: [] }) : undefined),
      ],
    });
    await h.call("gsc_list_sitemaps", { site: "example.com" });
    const res = await h.call("gsc_list_sitemaps", { site: "new.dev" });
    expect(res.isToolError).toBe(false);
    expect(res.site).toBe("sc-domain:new.dev");
    expect(lists).toBe(2);
  });
});

const TIKTOK: SiteEntry = {
  siteUrl: "sc-creator-profile:tiktok.com/user/xyz",
  permissionLevel: "siteOwner",
  platformProperty: { platform: "tiktok", handle: "xyz" },
};
const YOUTUBE: SiteEntry = {
  siteUrl: "sc-creator-profile:youtube.com/@mgcrea",
  permissionLevel: "siteOwner",
  platformProperty: { platform: "youtube", handle: "@mgcrea" },
};
const INSTAGRAM: SiteEntry = {
  siteUrl: "sc-creator-profile:instagram.com/mgcrea",
  permissionLevel: "siteFullUser",
  platformProperty: { platform: "instagram", handle: "mgcrea" },
};
const WITH_PLATFORMS = [...SITES, TIKTOK, YOUTUBE, INSTAGRAM];

describe("platform properties", () => {
  it("takes a platform property id verbatim, or with another case and a trailing slash", () => {
    expect(resolveSite(TIKTOK.siteUrl, WITH_PLATFORMS)).toEqual({
      siteUrl: TIKTOK.siteUrl,
      permissionLevel: "siteOwner",
      kind: "platform",
    });
    const r = resolveSite("SC-CREATOR-PROFILE:TikTok.com/user/xyz/", WITH_PLATFORMS);
    expect(r.siteUrl).toBe(TIKTOK.siteUrl);
    expect(r.note).toContain("platform property");
  });

  it("resolves a handle, with or without the @ the platform reports", () => {
    const r = resolveSite("@XYZ", WITH_PLATFORMS);
    expect(r.siteUrl).toBe(TIKTOK.siteUrl);
    expect(r.note).toContain("tiktok");
  });

  it("refuses a handle shared by several platforms, naming them", () => {
    const err = thrown(() => resolveSite("@mgcrea", WITH_PLATFORMS));
    expect(err.message).toContain(YOUTUBE.siteUrl);
    expect(err.message).toContain(INSTAGRAM.siteUrl);
  });

  it("fails an unknown handle or platform id with the accessible list", () => {
    expect(thrown(() => resolveSite("@nobody", WITH_PLATFORMS)).message).toContain("handle");
    expect(
      thrown(() => resolveSite("sc-creator-profile:x.com/nobody", WITH_PLATFORMS)),
    ).toBeInstanceOf(PreconditionError);
  });

  it("never matches a platform property for a bare host or URL", () => {
    expect(thrown(() => resolveSite("tiktok.com", [TIKTOK]))).toBeInstanceOf(PreconditionError);
    expect(thrown(() => resolveSite("https://tiktok.com/user/xyz", [TIKTOK]))).toBeInstanceOf(
      PreconditionError,
    );
  });

  it("holds no URLs", () => {
    expect(urlInProperty("https://tiktok.com/user/xyz", TIKTOK.siteUrl)).toBe(false);
  });

  it("lists platform properties with their kind, platform and handle", async () => {
    const h = await connect(CLIENT_ENV, { sites: WITH_PLATFORMS });
    const res = await h.call("gsc_list_sites");
    const sites = res.sites as Record<string, unknown>[];
    expect(sites.find((s) => s.site_url === TIKTOK.siteUrl)).toEqual({
      site_url: TIKTOK.siteUrl,
      kind: "platform",
      permission_level: "siteOwner",
      platform: "tiktok",
      handle: "xyz",
    });
    const domain = sites.find((s) => s.site_url === "sc-domain:example.com");
    expect(domain).toEqual({
      site_url: "sc-domain:example.com",
      kind: "domain",
      permission_level: "siteOwner",
    });
  });

  it("refuses URL Inspection and sitemaps before spending a request", async () => {
    const h = await connect(CLIENT_ENV, { sites: WITH_PLATFORMS });
    const inspect = await h.call("gsc_inspect_url", {
      site: "@xyz",
      url: "https://tiktok.com/user/xyz",
    });
    expect(inspect.isToolError).toBe(true);
    expect(String(inspect.error)).toContain("platform property");
    expect(String(inspect.remedy)).toContain("gsc_query_search_analytics");
    const sitemaps = await h.call("gsc_list_sitemaps", { site: TIKTOK.siteUrl });
    expect(sitemaps.isToolError).toBe(true);
    expect(h.apiCalls()).toHaveLength(0);
  });
});
