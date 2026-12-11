import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

import { comparePeriods, type KeyedRow } from "#/analytics/compare";
import { resolvePrevious, resolveRange, type DateRange } from "#/analytics/dates";
import { PreconditionError } from "#/client/errors";
import { sitePath, type GscClient } from "#/client/gsc";
import { round, shapeRow, totalsOf, type AnalyticsRow, type Metrics } from "#/client/shape";
import type { ToolContext } from "#/tools/index";
import {
  compact,
  dateArg,
  DIMENSIONS,
  filtersArg,
  GENERATIVE_AI_START,
  GENERATIVE_AI_TYPES,
  scopeArg,
  scopedToSite,
  siteArg,
  typeArg,
  type Dimension,
  type Filter,
} from "#/tools/util";

/** Rows fetched per period by gsc_compare_periods: the default `depth`, and its ceiling. */
export const COMPARE_DEFAULT_DEPTH = 1000;
export const COMPARE_MAX_DEPTH = 5000;

type QueryInput = {
  dimensions: Dimension[];
  type: string;
  filters?: Filter[] | undefined;
  aggregation?: string | undefined;
  data_state?: string | undefined;
  scope?: string | undefined;
};

/**
 * Catch the combinations Search Console rejects, before spending quota on a
 * 400, and say what to do instead. Returns the effective data_state.
 */
export const validateQuery = (input: QueryInput): { dataState?: string; notes: string[] } => {
  const notes: string[] = [];
  const dims = new Set(input.dimensions);
  if (dims.size !== input.dimensions.length) {
    throw new PreconditionError("A dimension appears twice in `dimensions`.");
  }
  const filtered = new Set((input.filters ?? []).map((f) => f.dimension));
  if (input.scope === "generativeAi") {
    if (!GENERATIVE_AI_TYPES.includes(input.type)) {
      throw new PreconditionError(
        `scope "generativeAi" is not available for type "${input.type}": use web, webMultimodal or discover.`,
      );
    }
    if (dims.has("query") || filtered.has("query")) {
      throw new PreconditionError(
        'scope "generativeAi" has no query-level data: group or filter by page, country, device or date instead.',
      );
    }
  }
  const noQuery = input.type === "discover" || input.type === "googleNews";
  if (noQuery && (dims.has("query") || filtered.has("query"))) {
    throw new PreconditionError(
      `type "${input.type}" has no query data: Discover and Google News are not searched. Group by page instead.`,
    );
  }
  if (noQuery && input.aggregation === "byProperty") {
    throw new PreconditionError(
      `aggregation "byProperty" is not supported for type "${input.type}".`,
    );
  }
  if ((dims.has("page") || filtered.has("page")) && input.aggregation === "byProperty") {
    throw new PreconditionError(
      'Grouping or filtering by page cannot be aggregated by property: use aggregation "auto" or "byPage".',
    );
  }
  if (
    (dims.has("brandedClassification") || filtered.has("brandedClassification")) &&
    filtered.has("query")
  ) {
    throw new PreconditionError("brandedClassification cannot be combined with a query filter.");
  }
  for (const f of input.filters ?? []) {
    if (f.dimension === "brandedClassification" && f.operator !== "equals") {
      throw new PreconditionError(
        "brandedClassification filters support only the equals operator.",
      );
    }
  }
  let dataState = input.data_state;
  if (dims.has("hour")) {
    if (dataState === undefined) {
      dataState = "hourly_all";
      notes.push('data_state set to "hourly_all", which the hour dimension requires.');
    } else if (dataState !== "hourly_all") {
      throw new PreconditionError(
        `The hour dimension requires data_state "hourly_all", not "${dataState}". Hourly data covers about the last 10 days.`,
      );
    }
  }
  return { ...(dataState ? { dataState } : {}), notes };
};

export const buildQueryBody = (
  range: DateRange,
  input: QueryInput & { rowLimit: number; startRow: number; dataState?: string | undefined },
): Record<string, unknown> =>
  compact({
    startDate: range.start_date,
    endDate: range.end_date,
    dimensions: input.dimensions.length > 0 ? input.dimensions : undefined,
    type: input.type,
    dimensionFilterGroups:
      input.filters && input.filters.length > 0
        ? [{ groupType: "and", filters: input.filters }]
        : undefined,
    aggregationType: input.aggregation,
    rowLimit: input.rowLimit,
    startRow: input.startRow > 0 ? input.startRow : undefined,
    dataState: input.dataState,
    scope: input.scope,
  });

/**
 * Generative AI data starts on GENERATIVE_AI_START. A period wholly before it
 * can only come back empty, which reads as "no AI traffic"; one straddling it
 * is half-empty, which reads as growth. Throws for the first, notes the second.
 */
export const checkGenerativeAiRange = (
  scope: string | undefined,
  range: DateRange,
  label = "The range",
): string[] => {
  if (scope !== "generativeAi") return [];
  if (range.end_date < GENERATIVE_AI_START) {
    throw new PreconditionError(
      `${label} (${range.start_date} to ${range.end_date}) ends before ${GENERATIVE_AI_START}, the first ` +
        'day Search Console has generative AI data for, so scope "generativeAi" can only return nothing.',
    );
  }
  return range.start_date < GENERATIVE_AI_START
    ? [
        `${label} starts before ${GENERATIVE_AI_START}, when generative AI data begins: the days before it ` +
          "count as zero.",
      ]
    : [];
};

const EMPTY_GENERATIVE_AI_NOTE =
  "No rows: this property had no generative AI impressions in the period for this type and filters.";

type QueryResponse = {
  rows?: unknown[];
  responseAggregationType?: string;
  metadata?: Record<string, unknown>;
};

const runQuery = (
  client: GscClient,
  siteUrl: string,
  body: Record<string, unknown>,
): Promise<QueryResponse> =>
  client.request<QueryResponse>("POST", `${sitePath(siteUrl)}/searchAnalytics/query`, { body });

const QUERY_DESCRIPTION =
  "Search performance for a property: clicks, impressions, CTR and average position, grouped by " +
  "the dimensions you pick (date, hour, query, page, country, device, searchAppearance, " +
  "brandedClassification). Rows come back with named fields ({query, page, clicks, impressions, " +
  "ctr, position}), sorted by clicks (by date when grouped by date), plus `returned_totals`: the sum " +
  "of the RETURNED rows only, not the property total (rows past row_limit are not counted, and " +
  "query-grouped rows omit anonymized queries); and `next_start_row` " +
  "when there may be more. Dates are Pacific-time calendar days; data lags 2-3 days and is kept 16 " +
  "months; the default range is the 28 days ending 3 days ago. QUOTA: grouping or filtering by page " +
  "or query, and long ranges, are the expensive part of the 10-minute and daily load quotas — ask " +
  "for the dimensions you need, not all of them. The hour dimension needs data_state hourly_all (set " +
  "for you) and covers only about the last 10 days, which is then the default range. scope " +
  "generativeAi narrows it all to AI Overviews, AI Mode and Discover's AI features (clicks, " +
  "impressions and CTR, no position). To find what changed between two periods use " +
  "gsc_compare_periods instead of two queries.";

const metricArg = z
  .enum(["clicks", "impressions", "ctr", "position"])
  .default("clicks")
  .describe(
    "What to rank gainers and losers by. Defaults to clicks. For position lower is better, so a " +
      "gainer's change is negative.",
  );

const rangeObject = (what: string) =>
  z
    .object({
      start_date: dateArg(`First day of the ${what} period`),
      end_date: dateArg(`Last day of the ${what} period`),
    })
    .optional();

export const registerAnalyticsTools = (
  server: McpServer,
  client: GscClient,
  ctx: ToolContext,
): void => {
  server.registerTool(
    "gsc_query_search_analytics",
    {
      title: "Search Console: Query Search Analytics",
      description: QUERY_DESCRIPTION,
      inputSchema: z.object({
        site: siteArg,
        start_date: dateArg("First day"),
        end_date: dateArg("Last day"),
        dimensions: z
          .array(z.enum(DIMENSIONS))
          .max(DIMENSIONS.length)
          .default([])
          .describe(
            'Group by these, in this order, e.g. ["query"] or ["page","device"]. Empty (the default) ' +
              "returns one row of property totals. Each row carries a named field per dimension. " +
              "brandedClassification (BRANDED/NON_BRANDED) has data from 2026-02-21 on, only for " +
              "properties with enough volume.",
          ),
        type: typeArg,
        filters: filtersArg,
        aggregation: z
          .enum(["auto", "byPage", "byProperty", "byNewsShowcasePanel"])
          .optional()
          .describe(
            "How results are aggregated. auto (Google's default) is by page when grouping or " +
              "filtering by page, by property otherwise; byProperty cannot be used with page.",
          ),
        data_state: z
          .enum(["final", "all", "hourly_all"])
          .optional()
          .describe(
            "final (Google's default): finalized data only. all: include the fresh, still-changing " +
              "last days. hourly_all: required by, and set automatically for, the hour dimension.",
          ),
        scope: scopeArg,
        row_limit: z
          .number()
          .int()
          .min(1)
          .max(25_000)
          .default(100)
          .describe(
            "Rows to return (1-25000). Defaults to 100. Every row lands in the conversation, so " +
              "raise it deliberately; page with start_row instead of asking for thousands.",
          ),
        start_row: z
          .number()
          .int()
          .min(0)
          .default(0)
          .describe(
            "Zero-based row offset, for paging: pass the previous response's next_start_row.",
          ),
      }),
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (args) =>
      scopedToSite(client, args.site, async (resolved) => {
        const { dataState, notes } = validateQuery(args);
        const { range, warnings } = resolveRange(args, ctx.now(), { dataState });
        const scopeNotes = checkGenerativeAiRange(args.scope, range);
        const body = buildQueryBody(range, {
          ...args,
          rowLimit: args.row_limit,
          startRow: args.start_row,
          dataState,
        });
        const res = await runQuery(client, resolved.siteUrl, body);
        const rows = (res.rows ?? []).map((r) => shapeRow(r, args.dimensions));
        const metadata = res.metadata ?? {};
        const allNotes = [
          ...warnings,
          ...notes,
          ...scopeNotes,
          ...(args.scope === "generativeAi" && rows.length === 0 && args.start_row === 0
            ? [EMPTY_GENERATIVE_AI_NOTE]
            : []),
        ];
        return {
          request: compact({
            start_date: range.start_date,
            end_date: range.end_date,
            dimensions: args.dimensions,
            type: args.type,
            scope: args.scope,
            data_state: dataState,
            aggregation: args.aggregation,
            filters: args.filters,
            start_row: args.start_row > 0 ? args.start_row : undefined,
          }),
          row_count: rows.length,
          returned_totals: totalsOf(rows),
          rows,
          ...(rows.length === args.row_limit
            ? { next_start_row: args.start_row + args.row_limit }
            : {}),
          ...(res.responseAggregationType ? { aggregation: res.responseAggregationType } : {}),
          ...(typeof metadata.first_incomplete_date === "string"
            ? { first_incomplete_date: metadata.first_incomplete_date }
            : {}),
          ...(typeof metadata.first_incomplete_hour === "string"
            ? { first_incomplete_hour: metadata.first_incomplete_hour }
            : {}),
          ...(allNotes.length > 0 ? { notes: allNotes } : {}),
        };
      }),
  );

  server.registerTool(
    "gsc_compare_periods",
    {
      title: "Search Console: Compare Periods",
      description:
        "What changed between two periods, by one dimension: the top gainers and losers present in " +
        "both, keys that are new or lost, and each period's `returned_totals`. This is the tool for \"what " +
        'dropped?" or "which pages grew?" — prefer it over two gsc_query_search_analytics calls and ' +
        "diffing them by eye. Defaults: current = the 28 days ending 3 days ago (Pacific), previous " +
        "= the same-length window just before it. Runs two queries of `depth` rows each (1,000 by " +
        "default); by query or page that is the expensive kind of load quota, so do not loop it. " +
        "`returned_totals` sum the fetched rows only, not the property: rows past `depth` are not " +
        "counted, and by query anonymized queries are missing. When a period fills `depth`, " +
        "`truncated` is set and some new/lost keys may only have crossed the cut.",
      inputSchema: z.object({
        site: siteArg,
        dimension: z
          .enum(["query", "page", "country", "device"])
          .describe('The one dimension to compare by, e.g. page for "which pages lost traffic".'),
        metric: metricArg,
        current: rangeObject("current").describe(
          "The period to explain. Defaults to the 28 days ending 3 days ago (Pacific).",
        ),
        previous: rangeObject("previous").describe(
          "The baseline. Defaults to the same number of days immediately before `current`; with only " +
            "one bound given, the other is set so it is as long as `current`. Must not overlap it. Pass " +
            "the same dates a year earlier for a year-over-year view.",
        ),
        type: typeArg,
        scope: scopeArg,
        filters: filtersArg,
        limit: z
          .number()
          .int()
          .min(1)
          .max(100)
          .default(25)
          .describe("How many gainers, losers, new and lost keys to return, each. Defaults to 25."),
        depth: z
          .number()
          .int()
          .min(1)
          .max(COMPARE_MAX_DEPTH)
          .default(COMPARE_DEFAULT_DEPTH)
          .describe(
            `Rows fetched per period (1-${COMPARE_MAX_DEPTH}), top keys by clicks. Defaults to ` +
              `${COMPARE_DEFAULT_DEPTH}. Deeper finds smaller movers and fewer false new/lost keys, ` +
              "but grouping by query or page is what spends the 10-minute and daily load quotas, and " +
              "the cost grows with the rows asked for — twice over, since both periods are queried. " +
              "Raise it only when `truncated` is set and the tail matters.",
          ),
      }),
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (args) =>
      scopedToSite(client, args.site, async (resolved) => {
        const now = ctx.now();
        const cur = resolveRange(args.current ?? {}, now);
        const prev = resolvePrevious(cur.range, args.previous, now);
        const base = {
          dimensions: [args.dimension] as Dimension[],
          type: args.type,
          filters: args.filters,
          scope: args.scope,
        };
        validateQuery(base);
        if (args.metric === "position") {
          if (args.type === "discover" || args.type === "googleNews") {
            throw new PreconditionError(
              `type "${args.type}" has no position: rank by clicks, impressions or ctr instead.`,
            );
          }
          if (args.scope === "generativeAi") {
            throw new PreconditionError(
              'scope "generativeAi" has no position: rank by clicks, impressions or ctr instead.',
            );
          }
        }
        const scopeNotes = [
          ...checkGenerativeAiRange(args.scope, cur.range, "The current period"),
          ...checkGenerativeAiRange(args.scope, prev.range, "The previous period"),
        ];
        const fetchPeriod = async (range: DateRange) => {
          const res = await runQuery(
            client,
            resolved.siteUrl,
            buildQueryBody(range, { ...base, rowLimit: args.depth, startRow: 0 }),
          );
          const rows = (res.rows ?? []).map((r) => shapeRow(r, base.dimensions));
          return rows;
        };
        const [currentRows, previousRows] = await Promise.all([
          fetchPeriod(cur.range),
          fetchPeriod(prev.range),
        ]);
        const keyed = (rows: AnalyticsRow[]): KeyedRow[] =>
          rows.map((r) => {
            const { [args.dimension]: key, clicks, impressions, ctr, position } = r;
            return {
              key: String(key),
              clicks,
              impressions,
              ctr,
              ...(position !== undefined ? { position } : {}),
            };
          });
        const result = comparePeriods(
          keyed(currentRows),
          keyed(previousRows),
          args.metric,
          args.limit,
        );
        const curTotals = totalsOf(currentRows);
        const prevTotals = totalsOf(previousRows);
        const dim = args.dimension;
        const rename = <T extends { key: string }>(e: T) => {
          const { key, ...rest } = e;
          return { [dim]: key, ...rest };
        };
        const notes = [...cur.warnings, ...prev.warnings, ...scopeNotes];
        const truncated = {
          current: currentRows.length >= args.depth,
          previous: previousRows.length >= args.depth,
        };
        return {
          dimension: dim,
          metric: args.metric,
          ...(args.scope ? { scope: args.scope } : {}),
          current_period: { ...cur.range, rows: currentRows.length, returned_totals: curTotals },
          previous_period: {
            ...prev.range,
            rows: previousRows.length,
            returned_totals: prevTotals,
          },
          returned_totals_change: totalsChange(prevTotals, curTotals),
          gainers: result.gainers.map(rename),
          losers: result.losers.map(rename),
          new: result.new.map(rename),
          lost: result.lost.map(rename),
          counts: result.counts,
          ...(truncated.current || truncated.previous ? { truncated } : {}),
          ...(notes.length > 0 ? { notes } : {}),
        };
      }),
  );
};

const totalsChange = (prev: Metrics, cur: Metrics): Record<string, number> =>
  compact({
    clicks: cur.clicks - prev.clicks,
    impressions: cur.impressions - prev.impressions,
    ctr: round(cur.ctr - prev.ctr, 4),
    position:
      cur.position !== undefined && prev.position !== undefined
        ? round(cur.position - prev.position, 1)
        : undefined,
  }) as Record<string, number>;
