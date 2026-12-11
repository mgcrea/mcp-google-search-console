import { describe, expect, it } from "vitest";

import { comparePeriods } from "#/analytics/compare";
import {
  addDays,
  defaultRange,
  pacificToday,
  previousRange,
  resolvePrevious,
  resolveRange,
} from "#/analytics/dates";
import { shapeRow, totalsOf } from "#/client/shape";
import { CLIENT_ENV, connect, jsonResponse, NOW, on, type Call } from "#test/helpers";

const QUERY_PATH = "/webmasters/v3/sites/sc-domain%3Aexample.com/searchAnalytics/query";

describe("Pacific dates", () => {
  it("uses the Los Angeles calendar day, not UTC", () => {
    expect(pacificToday(new Date("2026-11-18T12:00:00Z"))).toBe("2026-11-18");
    // 05:00 UTC is still the previous evening in Los Angeles.
    expect(pacificToday(new Date("2026-11-18T05:00:00Z"))).toBe("2026-11-17");
  });

  it("defaults to the 28 days ending 3 days ago", () => {
    expect(defaultRange(NOW)).toEqual({ start_date: "2026-10-19", end_date: "2026-11-15" });
  });

  it("builds the previous window of the same length, just before", () => {
    expect(previousRange({ start_date: "2026-10-19", end_date: "2026-11-15" })).toEqual({
      start_date: "2026-09-21",
      end_date: "2026-10-18",
    });
    expect(addDays("2026-03-01", -1)).toBe("2026-02-28");
  });

  it("validates and warns", () => {
    expect(() => resolveRange({ start_date: "2026-02-30" }, NOW)).toThrow(/real/);
    expect(() => resolveRange({ start_date: "2026-11-10", end_date: "2026-11-01" }, NOW)).toThrow(
      /after/,
    );
    expect(
      resolveRange({ start_date: "2024-01-01", end_date: "2024-01-31" }, NOW).warnings[0],
    ).toContain("16-month");
    expect(resolveRange({ end_date: "2026-11-18" }, NOW).warnings[0]).toContain("incomplete");
    expect(resolveRange({ end_date: "2026-11-01" }, NOW).range.start_date).toBe("2026-10-05");
  });
});

describe("date defaults (review 2026-11-18)", () => {
  it("runs a lone recent start_date to today when fresh data is asked for", () => {
    expect(resolveRange({ start_date: "2026-11-16" }, NOW, { dataState: "all" }).range).toEqual({
      start_date: "2026-11-16",
      end_date: "2026-11-18",
    });
    // With final data the end follows the start instead of erroring.
    expect(resolveRange({ start_date: "2026-11-17" }, NOW).range.end_date).toBe("2026-11-17");
  });

  it("gives a lone hourly end_date a 10-day window", () => {
    expect(
      resolveRange({ end_date: "2026-11-17" }, NOW, { dataState: "hourly_all" }).range,
    ).toEqual({
      start_date: "2026-11-08",
      end_date: "2026-11-17",
    });
  });

  it("fills a half-given previous period to the current length, and refuses overlap", () => {
    const current = { start_date: "2026-11-09", end_date: "2026-11-15" };
    expect(resolvePrevious(current, { end_date: "2025-11-15" }, NOW).range).toEqual({
      start_date: "2025-11-09",
      end_date: "2025-11-15",
    });
    expect(resolvePrevious(current, { start_date: "2026-10-01" }, NOW).range).toEqual({
      start_date: "2026-10-01",
      end_date: "2026-10-07",
    });
    expect(() => resolvePrevious(current, { start_date: "2026-11-05" }, NOW)).toThrow(/overlaps/);
  });

  it("warns when a defaulted previous period falls past retention", () => {
    const current = { start_date: "2025-08-01", end_date: "2025-08-28" };
    expect(resolvePrevious(current, undefined, NOW).warnings[0]).toContain("16-month");
  });
});

describe("row shaping", () => {
  it("names positional keys and rounds the ratios", () => {
    expect(
      shapeRow(
        {
          keys: ["shoes", "https://x/"],
          clicks: 3,
          impressions: 70,
          ctr: 0.042857142857,
          position: 4.56789,
        },
        ["query", "page"],
      ),
    ).toEqual({
      query: "shoes",
      page: "https://x/",
      clicks: 3,
      impressions: 70,
      ctr: 0.0429,
      position: 4.6,
    });
  });

  it("totals the rows with an impression-weighted position", () => {
    expect(
      totalsOf([
        { clicks: 10, impressions: 100, position: 2 },
        { clicks: 0, impressions: 300, position: 10 },
      ]),
    ).toEqual({ clicks: 10, impressions: 400, ctr: 0.025, position: 8 });
  });
});

const analyticsRoute = (
  sent: Call[],
  rows: (call: Call) => unknown[],
  extra: Record<string, unknown> = {},
) =>
  on("POST", QUERY_PATH, (c) => {
    sent.push(c);
    return jsonResponse({ rows: rows(c), responseAggregationType: "byProperty", ...extra });
  });

describe("gsc_query_search_analytics", () => {
  it("sends the request Search Console expects and shapes the answer", async () => {
    const sent: Call[] = [];
    const h = await connect(CLIENT_ENV, {
      routes: [
        analyticsRoute(sent, () => [
          { keys: ["shoes", "MOBILE"], clicks: 5, impressions: 50, ctr: 0.1, position: 3.33 },
          { keys: ["boots", "DESKTOP"], clicks: 1, impressions: 50, ctr: 0.02, position: 7.66 },
        ]),
      ],
    });
    const res = await h.call("gsc_query_search_analytics", {
      site: "example.com",
      dimensions: ["query", "device"],
      filters: [{ dimension: "page", operator: "contains", expression: "/shop/" }],
    });
    expect(res.isToolError).toBe(false);
    expect(sent[0]?.body).toEqual({
      startDate: "2026-10-19",
      endDate: "2026-11-15",
      dimensions: ["query", "device"],
      type: "web",
      dimensionFilterGroups: [
        {
          groupType: "and",
          filters: [{ dimension: "page", operator: "contains", expression: "/shop/" }],
        },
      ],
      rowLimit: 100,
    });
    expect(res.site).toBe("sc-domain:example.com");
    expect(res.request).toMatchObject({
      start_date: "2026-10-19",
      end_date: "2026-11-15",
      dimensions: ["query", "device"],
    });
    expect(res.rows).toEqual([
      { query: "shoes", device: "MOBILE", clicks: 5, impressions: 50, ctr: 0.1, position: 3.3 },
      { query: "boots", device: "DESKTOP", clicks: 1, impressions: 50, ctr: 0.02, position: 7.7 },
    ]);
    expect(res.returned_totals).toEqual({ clicks: 6, impressions: 100, ctr: 0.06, position: 5.5 });
    expect(res.totals).toBeUndefined();
    expect(res.next_start_row).toBeUndefined();
  });

  it("returns next_start_row when the page is full", async () => {
    const sent: Call[] = [];
    const h = await connect(CLIENT_ENV, {
      routes: [
        analyticsRoute(sent, (c) =>
          Array.from({ length: Number((c.body as { rowLimit: number }).rowLimit) }, (_, i) => ({
            keys: [`q${i}`],
            clicks: 1,
            impressions: 2,
            ctr: 0.5,
            position: 1,
          })),
        ),
      ],
    });
    const res = await h.call("gsc_query_search_analytics", {
      site: "sc-domain:example.com",
      dimensions: ["query"],
      row_limit: 3,
      start_row: 6,
    });
    expect(res.row_count).toBe(3);
    expect(res.next_start_row).toBe(9);
    expect(sent[0]?.body).toMatchObject({ rowLimit: 3, startRow: 6 });
  });

  it("sets data_state hourly_all for the hour dimension, and refuses a conflicting one", async () => {
    const sent: Call[] = [];
    const h = await connect(CLIENT_ENV, {
      routes: [
        analyticsRoute(sent, () => [], {
          metadata: { first_incomplete_hour: "2026-11-18T03:00:00-08:00" },
        }),
      ],
    });
    const res = await h.call("gsc_query_search_analytics", {
      site: "example.com",
      dimensions: ["hour"],
    });
    expect(sent[0]?.body).toMatchObject({ dataState: "hourly_all", dimensions: ["hour"] });
    expect(res.first_incomplete_hour).toBe("2026-11-18T03:00:00-08:00");
    expect(String((res.notes as string[]).join(" "))).toContain("hourly_all");

    const bad = await h.call("gsc_query_search_analytics", {
      site: "example.com",
      dimensions: ["hour"],
      data_state: "final",
    });
    expect(bad.isToolError).toBe(true);
    expect(sent).toHaveLength(1);
  });

  it("defaults the hour dimension to the last 10 days, up to today", async () => {
    const sent: Call[] = [];
    const h = await connect(CLIENT_ENV, { routes: [analyticsRoute(sent, () => [])] });
    const res = await h.call("gsc_query_search_analytics", {
      site: "example.com",
      dimensions: ["hour"],
    });
    expect(sent[0]?.body).toMatchObject({ startDate: "2026-11-09", endDate: "2026-11-18" });
    // Fresh data was asked for, so no "incomplete" warning.
    expect((res.notes as string[]).join(" ")).not.toContain("incomplete");
  });

  it("refuses query data for discover before spending quota", async () => {
    const h = await connect(CLIENT_ENV);
    const res = await h.call("gsc_query_search_analytics", {
      site: "example.com",
      type: "discover",
      dimensions: ["query"],
    });
    expect(res.isToolError).toBe(true);
    expect(String(res.error)).toContain("Discover");
    expect(h.apiCalls()).toHaveLength(0);
  });

  it("refuses byProperty aggregation with page", async () => {
    const h = await connect(CLIENT_ENV);
    const res = await h.call("gsc_query_search_analytics", {
      site: "example.com",
      dimensions: ["page"],
      aggregation: "byProperty",
    });
    expect(res.isToolError).toBe(true);
    expect(h.apiCalls()).toHaveLength(0);
  });

  it("states the load-quota cost, the lag, Pacific dates and the hourly constraint", async () => {
    const tool = await (await connect(CLIENT_ENV)).tool("gsc_query_search_analytics");
    for (const phrase of [
      "load quota",
      "2-3 days",
      "Pacific",
      "hourly_all",
      "gsc_compare_periods",
    ]) {
      expect(tool?.description, phrase).toContain(phrase);
    }
  });
});

const m = (key: string, clicks: number, position = 5) => ({
  key,
  clicks,
  impressions: clicks * 10,
  ctr: 0.1,
  position,
});

describe("comparePeriods", () => {
  it("splits gainers, losers, new and lost keys", () => {
    const current = [m("a", 50), m("b", 5), m("c", 20), m("new", 7)];
    const previous = [m("a", 10), m("b", 30), m("c", 20), m("gone", 9)];
    const r = comparePeriods(current, previous, "clicks", 10);
    expect(r.gainers.map((e) => [e.key, e.change])).toEqual([["a", 40]]);
    expect(r.losers.map((e) => [e.key, e.change])).toEqual([["b", -25]]);
    expect(r.new.map((e) => e.key)).toEqual(["new"]);
    expect(r.lost.map((e) => e.key)).toEqual(["gone"]);
    expect(r.counts).toEqual({ both: 3, new: 1, lost: 1, unchanged: 1 });
  });

  it("treats a lower position as a gain", () => {
    const r = comparePeriods(
      [m("up", 1, 2), m("down", 1, 9)],
      [m("up", 1, 8), m("down", 1, 3)],
      "position",
      10,
    );
    expect(r.gainers.map((e) => [e.key, e.change])).toEqual([["up", -6]]);
    expect(r.losers.map((e) => [e.key, e.change])).toEqual([["down", 6]]);
  });

  it("caps every list at the limit, biggest movers first", () => {
    const current = [m("x", 100), m("y", 60), m("z", 30)];
    const previous = [m("x", 0), m("y", 0), m("z", 0)];
    expect(comparePeriods(current, previous, "clicks", 2).gainers.map((e) => e.key)).toEqual([
      "x",
      "y",
    ]);
  });
});

describe("gsc_compare_periods", () => {
  it("runs both periods and joins them by key", async () => {
    const sent: Call[] = [];
    const h = await connect(CLIENT_ENV, {
      routes: [
        analyticsRoute(sent, (c) =>
          (c.body as { startDate: string }).startDate === "2026-10-19"
            ? [
                { keys: ["/a"], clicks: 40, impressions: 400, ctr: 0.1, position: 3 },
                { keys: ["/b"], clicks: 2, impressions: 100, ctr: 0.02, position: 9 },
                { keys: ["/new"], clicks: 5, impressions: 50, ctr: 0.1, position: 4 },
              ]
            : [
                { keys: ["/a"], clicks: 10, impressions: 300, ctr: 0.0333, position: 5 },
                { keys: ["/b"], clicks: 30, impressions: 500, ctr: 0.06, position: 2 },
                { keys: ["/gone"], clicks: 8, impressions: 80, ctr: 0.1, position: 6 },
              ],
        ),
      ],
    });
    const res = await h.call("gsc_compare_periods", { site: "example.com", dimension: "page" });
    expect(res.isToolError).toBe(false);
    expect(
      sent.map((c) => [
        (c.body as Record<string, unknown>).startDate,
        (c.body as Record<string, unknown>).endDate,
      ]),
    ).toEqual(
      expect.arrayContaining([
        ["2026-10-19", "2026-11-15"],
        ["2026-09-21", "2026-10-18"],
      ]),
    );
    expect((sent[0]?.body as { rowLimit?: number } | undefined)?.rowLimit).toBe(1000);
    expect(res.gainers).toEqual([
      {
        page: "/a",
        previous: { clicks: 10, impressions: 300, ctr: 0.0333, position: 5 },
        current: { clicks: 40, impressions: 400, ctr: 0.1, position: 3 },
        change: 30,
      },
    ]);
    expect(
      (res.losers as { page: string; change: number }[]).map((e) => [e.page, e.change]),
    ).toEqual([["/b", -28]]);
    expect((res.new as { page: string }[]).map((e) => e.page)).toEqual(["/new"]);
    expect((res.lost as { page: string }[]).map((e) => e.page)).toEqual(["/gone"]);
    expect(res.current_period).toMatchObject({
      start_date: "2026-10-19",
      returned_totals: { clicks: 47 },
    });
    expect(res.previous_period).toMatchObject({
      end_date: "2026-10-18",
      returned_totals: { clicks: 48 },
    });
    expect(res.returned_totals_change).toMatchObject({ clicks: -1 });
    expect(res.truncated).toBeUndefined();
    expect(res.account).toBe("owner@example.com");
  });

  it("refuses ranking discover by position, which it does not have", async () => {
    const h = await connect(CLIENT_ENV);
    const res = await h.call("gsc_compare_periods", {
      site: "example.com",
      dimension: "page",
      type: "discover",
      metric: "position",
    });
    expect(res.isToolError).toBe(true);
    expect(h.apiCalls()).toHaveLength(0);
  });

  it("fetches `depth` rows per period, flags truncation at that depth, and caps it at 5000", async () => {
    const sent: Call[] = [];
    const h = await connect(CLIENT_ENV, {
      routes: [
        analyticsRoute(sent, (c) =>
          Array.from({ length: Number((c.body as { rowLimit: number }).rowLimit) }, (_, i) => ({
            keys: [`q${i}`],
            clicks: 1,
            impressions: 2,
            ctr: 0.5,
            position: 1,
          })),
        ),
      ],
    });
    const res = await h.call("gsc_compare_periods", {
      site: "example.com",
      dimension: "query",
      depth: 50,
    });
    expect(sent.map((c) => (c.body as { rowLimit: number }).rowLimit)).toEqual([50, 50]);
    expect(res.truncated).toEqual({ current: true, previous: true });
    const tooDeep = await h.call("gsc_compare_periods", {
      site: "example.com",
      dimension: "query",
      depth: 5001,
    });
    expect(tooDeep.isToolError).toBe(true);
    expect(sent).toHaveLength(2);
  });

  it("states the load-quota cost of depth", async () => {
    const tool = await (await connect(CLIENT_ENV)).tool("gsc_compare_periods");
    const props = (tool?.inputSchema.properties ?? {}) as Record<
      string,
      { description?: string; default?: number }
    >;
    const depth = props.depth;
    expect(depth?.default).toBe(1000);
    expect(depth?.description).toContain("load quota");
    expect(depth?.description).toContain("query or page");
  });
});

describe("generative AI scope", () => {
  it("sends scope generativeAi and returns rows without position", async () => {
    const sent: Call[] = [];
    const h = await connect(CLIENT_ENV, {
      routes: [
        analyticsRoute(sent, () => [{ keys: ["/a"], clicks: 4, impressions: 80, ctr: 0.05 }], {
          responseAggregationType: "byPage",
        }),
      ],
    });
    const res = await h.call("gsc_query_search_analytics", {
      site: "example.com",
      dimensions: ["page"],
      scope: "generativeAi",
    });
    expect(res.isToolError).toBe(false);
    expect(sent[0]?.body).toMatchObject({ type: "web", scope: "generativeAi" });
    expect(res.request).toMatchObject({ scope: "generativeAi" });
    expect(res.rows).toEqual([{ page: "/a", clicks: 4, impressions: 80, ctr: 0.05 }]);
    expect(res.notes).toBeUndefined();
  });

  it("leaves scope out of the request when not asked", async () => {
    const sent: Call[] = [];
    const h = await connect(CLIENT_ENV, { routes: [analyticsRoute(sent, () => [])] });
    await h.call("gsc_query_search_analytics", { site: "example.com" });
    expect(sent[0]?.body).not.toHaveProperty("scope");
  });

  it("says an empty answer means no generative AI impressions", async () => {
    const h = await connect(CLIENT_ENV, { routes: [analyticsRoute([], () => [])] });
    const res = await h.call("gsc_query_search_analytics", {
      site: "example.com",
      scope: "generativeAi",
    });
    expect((res.notes as string[]).join(" ")).toContain("no generative AI impressions");
  });

  it("refuses query data, and the types without AI data, before spending quota", async () => {
    const h = await connect(CLIENT_ENV);
    const byQuery = await h.call("gsc_query_search_analytics", {
      site: "example.com",
      dimensions: ["query"],
      scope: "generativeAi",
    });
    expect(byQuery.isToolError).toBe(true);
    expect(String(byQuery.error)).toContain("query");
    const filtered = await h.call("gsc_query_search_analytics", {
      site: "example.com",
      filters: [{ dimension: "query", expression: "shoes" }],
      scope: "generativeAi",
    });
    expect(filtered.isToolError).toBe(true);
    const image = await h.call("gsc_query_search_analytics", {
      site: "example.com",
      type: "image",
      scope: "generativeAi",
    });
    expect(image.isToolError).toBe(true);
    expect(String(image.error)).toContain("webMultimodal");
    expect(h.apiCalls()).toHaveLength(0);
  });

  it("allows discover and webMultimodal", async () => {
    const sent: Call[] = [];
    const h = await connect(CLIENT_ENV, { routes: [analyticsRoute(sent, () => [])] });
    for (const type of ["discover", "webMultimodal"]) {
      const res = await h.call("gsc_query_search_analytics", {
        site: "example.com",
        type,
        dimensions: ["page"],
        scope: "generativeAi",
      });
      expect(res.isToolError, type).toBe(false);
    }
    expect(sent).toHaveLength(2);
  });

  it("refuses a range ending before 2026-05-18 and notes one starting before it", async () => {
    const sent: Call[] = [];
    const h = await connect(CLIENT_ENV, { routes: [analyticsRoute(sent, () => [])] });
    const before = await h.call("gsc_query_search_analytics", {
      site: "example.com",
      start_date: "2026-04-01",
      end_date: "2026-05-17",
      scope: "generativeAi",
    });
    expect(before.isToolError).toBe(true);
    expect(String(before.error)).toContain("2026-05-18");
    expect(sent).toHaveLength(0);

    const straddling = await h.call("gsc_query_search_analytics", {
      site: "example.com",
      start_date: "2026-05-01",
      end_date: "2026-05-31",
      scope: "generativeAi",
    });
    expect(straddling.isToolError).toBe(false);
    expect((straddling.notes as string[]).join(" ")).toContain("count as zero");

    // The same dates are fine for overall data.
    const overall = await h.call("gsc_query_search_analytics", {
      site: "example.com",
      start_date: "2026-04-01",
      end_date: "2026-05-17",
    });
    expect(overall.isToolError).toBe(false);
  });

  it("compares generative AI periods, refusing position and a previous period before the data", async () => {
    const sent: Call[] = [];
    const h = await connect(CLIENT_ENV, {
      routes: [
        analyticsRoute(sent, () => [{ keys: ["/a"], clicks: 4, impressions: 80, ctr: 0.05 }]),
      ],
    });
    const res = await h.call("gsc_compare_periods", {
      site: "example.com",
      dimension: "page",
      scope: "generativeAi",
    });
    expect(res.isToolError).toBe(false);
    expect(res.scope).toBe("generativeAi");
    expect(sent.map((c) => (c.body as { scope?: string }).scope)).toEqual([
      "generativeAi",
      "generativeAi",
    ]);

    const position = await h.call("gsc_compare_periods", {
      site: "example.com",
      dimension: "page",
      metric: "position",
      scope: "generativeAi",
    });
    expect(position.isToolError).toBe(true);

    const yoy = await h.call("gsc_compare_periods", {
      site: "example.com",
      dimension: "page",
      scope: "generativeAi",
      previous: { start_date: "2025-10-19", end_date: "2025-11-15" },
    });
    expect(yoy.isToolError).toBe(true);
    expect(String(yoy.error)).toContain("previous period");
    expect(sent).toHaveLength(2);
  });

  it("queries a platform property by handle", async () => {
    const sent: Call[] = [];
    const h = await connect(CLIENT_ENV, {
      sites: [
        {
          siteUrl: "sc-creator-profile:tiktok.com/user/xyz",
          permissionLevel: "siteOwner",
          platformProperty: { platform: "tiktok", handle: "xyz" },
        },
      ],
      routes: [
        on(
          "POST",
          "/webmasters/v3/sites/sc-creator-profile%3Atiktok.com%2Fuser%2Fxyz/searchAnalytics/query",
          (c) => {
            sent.push(c);
            return jsonResponse({ rows: [{ clicks: 3, impressions: 30, ctr: 0.1, position: 2 }] });
          },
        ),
      ],
    });
    const res = await h.call("gsc_query_search_analytics", { site: "@xyz" });
    expect(res.isToolError).toBe(false);
    expect(res.site).toBe("sc-creator-profile:tiktok.com/user/xyz");
    expect(sent).toHaveLength(1);
  });
});
