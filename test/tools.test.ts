import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { ACCOUNT, CLIENT_ENV, connect, googleError, on, SITES, WRITE_ENV } from "#test/helpers";

const AUTH_TOOLS = ["gsc_auth_login", "gsc_auth_logout", "gsc_auth_status"];
const READ_TOOLS = [
  "gsc_compare_periods",
  "gsc_get_sitemap",
  "gsc_inspect_url",
  "gsc_inspect_urls",
  "gsc_list_sitemaps",
  "gsc_list_sites",
  "gsc_query_search_analytics",
  "gsc_request",
];
const WRITE_TOOLS = ["gsc_delete_sitemap", "gsc_submit_sitemap"];

describe("with no credentials configured", () => {
  // The regression that produces "MCP error -32000: Connection closed": a server
  // that exits on startup takes the credential-free tools with it and leaves no
  // way to discover what to configure.
  it("still connects, and serves only the auth tools", async () => {
    expect(await (await connect({})).toolNames()).toEqual(AUTH_TOOLS);
  });

  it("serves only the auth tools even with GSC_ALLOW_WRITES=1", async () => {
    expect(await (await connect({ GSC_ALLOW_WRITES: "1" })).toolNames()).toEqual(AUTH_TOOLS);
  });

  it("answers gsc_auth_status as a setup guide", async () => {
    const res = await (await connect({})).call("gsc_auth_status");
    expect(res.configured).toBe(false);
    expect(res.signedIn).toBe(false);
    const setup = (res.setup as string[]).join(" ");
    expect(setup).toContain("GSC_CLIENT_ID");
    expect(setup).toContain("Desktop app");
    expect(setup).toContain("searchconsole.googleapis.com");
    expect(setup).toContain("7 days");
  });

  it("answers gsc_auth_login with the setup steps rather than failing obscurely", async () => {
    const res = await (await connect({})).call("gsc_auth_login", { open: false });
    expect(res.signedIn).toBe(false);
    expect(res.setup).toBeDefined();
  });
});

describe("tool registration matrix", () => {
  it("registers the auth and read tools with an OAuth client and writes off", async () => {
    expect(await (await connect(CLIENT_ENV)).toolNames()).toEqual(
      [...AUTH_TOOLS, ...READ_TOOLS].toSorted(),
    );
  });

  it("adds exactly the sitemap write tools with GSC_ALLOW_WRITES=1", async () => {
    expect(await (await connect(WRITE_ENV)).toolNames()).toEqual(
      [...AUTH_TOOLS, ...READ_TOOLS, ...WRITE_TOOLS].toSorted(),
    );
  });

  it("treats GSC_ALLOW_WRITES=0 as off", async () => {
    const names = await (await connect({ ...CLIENT_ENV, GSC_ALLOW_WRITES: "0" })).toolNames();
    expect(names).toEqual([...AUTH_TOOLS, ...READ_TOOLS].toSorted());
  });

  it("narrows gsc_request to GET, with no confirm arg, when writes are off", async () => {
    const tool = await (await connect(CLIENT_ENV)).tool("gsc_request");
    const props = (tool?.inputSchema.properties ?? {}) as Record<string, { enum?: string[] }>;
    expect(props.method?.enum).toEqual(["GET"]);
    expect(props.confirm).toBeUndefined();
    expect(tool?.annotations?.readOnlyHint).toBe(true);
  });

  it("widens gsc_request with writes on", async () => {
    const tool = await (await connect(WRITE_ENV)).tool("gsc_request");
    const props = (tool?.inputSchema.properties ?? {}) as Record<string, { enum?: string[] }>;
    expect(props.method?.enum).toEqual(["GET", "POST", "PUT", "DELETE"]);
    expect(props.confirm).toBeDefined();
    expect(tool?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
  });
});

/**
 * The contract every tool owes the model, enforced mechanically: a missing
 * `.describe()` is invisible in review and at runtime, and makes the model guess.
 */
describe("tool contract", () => {
  it("gives every tool a service-prefixed title", async () => {
    // `title` is what a host renders in its permission dialog.
    const tools = (await (await connect(WRITE_ENV)).client.listTools()).tools;
    expect(tools.length).toBe(AUTH_TOOLS.length + READ_TOOLS.length + WRITE_TOOLS.length);
    for (const tool of tools) expect(tool.title, tool.name).toMatch(/^Search Console: /);
  });

  it("describes every input field, since that is all a model reads before choosing", async () => {
    for (const tool of (await (await connect(WRITE_ENV)).client.listTools()).tools) {
      const props = (tool.inputSchema.properties ?? {}) as Record<string, { description?: string }>;
      for (const [field, schema] of Object.entries(props)) {
        expect(schema.description, `${tool.name}.${field}`).toBeTruthy();
      }
    }
  });

  it("annotates every tool, and marks delete destructive and submit idempotent", async () => {
    const tools = (await (await connect(WRITE_ENV)).client.listTools()).tools;
    for (const tool of tools) expect(tool.annotations, tool.name).toBeDefined();
    const del = tools.find((t) => t.name === "gsc_delete_sitemap");
    expect(del?.annotations).toMatchObject({ destructiveHint: true, readOnlyHint: false });
    const submit = tools.find((t) => t.name === "gsc_submit_sitemap");
    expect(submit?.annotations).toMatchObject({ destructiveHint: false, idempotentHint: true });
    for (const name of READ_TOOLS.filter((n) => n !== "gsc_request")) {
      expect(tools.find((t) => t.name === name)?.annotations?.readOnlyHint, name).toBe(true);
    }
  });
});

describe("gsc_auth_status when signed in", () => {
  it("names the account and counts the accessible properties", async () => {
    const res = await (await connect(WRITE_ENV)).call("gsc_auth_status");
    expect(res.signedIn).toBe(true);
    expect(res.account).toBe(ACCOUNT);
    expect(res.properties).toEqual({ count: SITES.length });
    expect(String(res.writes)).toMatch(/^ENABLED/);
    expect(String(res.quota)).toContain("2,000");
  });

  it("still answers, with the error inline, when the property list fails", async () => {
    const h = await connect(CLIENT_ENV, {
      routes: [on("GET", "/webmasters/v3/sites", () => googleError(403, "accessNotConfigured"))],
    });
    const res = await h.call("gsc_auth_status");
    expect(res.isToolError).toBe(false);
    expect(res.signedIn).toBe(true);
    expect(String((res.properties as Record<string, unknown>).remedy)).toContain(
      "searchconsole.googleapis.com",
    );
  });
});

describe("rule 11: every data response says whose data and which property", () => {
  it("stamps account and resolved site, and explains a non-verbatim resolution", async () => {
    const h = await connect(CLIENT_ENV, {
      routes: [
        on(
          "GET",
          "/webmasters/v3/sites/sc-domain%3Aexample.com/sitemaps",
          () => new Response(JSON.stringify({}), { status: 200 }),
        ),
      ],
    });
    const res = await h.call("gsc_list_sitemaps", { site: "example.com" });
    expect(res.isToolError).toBe(false);
    expect(res.account).toBe(ACCOUNT);
    expect(res.site).toBe("sc-domain:example.com");
    expect((res.resolved_site as Record<string, string>).note).toContain("domain property");
  });

  it("lists sites with their kind and permission, under the account", async () => {
    const res = await (await connect(CLIENT_ENV)).call("gsc_list_sites");
    expect(res.account).toBe(ACCOUNT);
    expect(res.count).toBe(SITES.length);
    expect(res.sites).toContainEqual({
      site_url: "sc-domain:example.com",
      kind: "domain",
      permission_level: "siteOwner",
    });
    expect(res.sites).toContainEqual({
      site_url: "https://blog.other.org/",
      kind: "url-prefix",
      permission_level: "siteOwner",
    });
  });

  it("refuses an unknown property, listing the accessible ones", async () => {
    const h = await connect(CLIENT_ENV);
    const res = await h.call("gsc_list_sitemaps", { site: "nothere.com" });
    expect(res.isToolError).toBe(true);
    expect(String(res.error)).toContain("nothere.com");
    expect((res.details as { accessible_properties: string[] }).accessible_properties).toEqual(
      SITES.map((s) => s.siteUrl),
    );
    expect(h.apiCalls()).toHaveLength(0);
  });

  it("refuses a property the account is listed on but not verified for", async () => {
    const res = await (
      await connect(CLIENT_ENV)
    ).call("gsc_list_sitemaps", {
      site: "https://unverified.net/",
    });
    expect(res.isToolError).toBe(true);
    expect(String(res.error)).toContain("siteUnverifiedUser");
  });
});

describe("a broken configuration still connects (rule 2)", () => {
  it("serves the auth tools and reports a malformed config file in gsc_auth_status", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "mcp-gsc-badcfg-")), "config.json");
    writeFileSync(path, "{ not json", { mode: 0o600 });
    const h = await connect({}, { configPath: path });
    expect(await h.toolNames()).toEqual(AUTH_TOOLS);
    const res = await h.call("gsc_auth_status");
    expect(res.configured).toBe(false);
    expect((res.config_issues as string[]).join(" ")).toContain("not valid JSON");
  });

  it("reports clamped tuning values beside a working configuration", async () => {
    const h = await connect({ ...CLIENT_ENV, GSC_MAX_RETRIES: "20" });
    expect(await h.toolNames()).toEqual([...AUTH_TOOLS, ...READ_TOOLS].toSorted());
    const res = await h.call("gsc_auth_status");
    expect(res.config_issues).toEqual(["GSC_MAX_RETRIES=20 is outside 0-10; using 10."]);
  });

  it("omits config_issues when there are none", async () => {
    expect(
      (await (await connect(CLIENT_ENV)).call("gsc_auth_status")).config_issues,
    ).toBeUndefined();
  });
});
