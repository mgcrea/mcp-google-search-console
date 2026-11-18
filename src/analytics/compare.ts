// Join two periods of single-dimension analytics rows by key, so "what dropped"
// is one answer rather than two lists the model has to diff by eye (and gets
// wrong past a few dozen rows). Pure: no MCP, no network.

import { round, type Metrics } from "#/client/shape";

export type CompareMetric = "clicks" | "impressions" | "ctr" | "position";

export type KeyedRow = Metrics & { key: string };

export type ChangeEntry = {
  key: string;
  previous: Metrics;
  current: Metrics;
  /** current − previous in the ranked metric. For position, negative is better. */
  change: number;
};

export type Comparison = {
  gainers: ChangeEntry[];
  losers: ChangeEntry[];
  new: { key: string; current: Metrics }[];
  lost: { key: string; previous: Metrics }[];
  counts: { both: number; new: number; lost: number; unchanged: number };
};

const metricsOf = (row: KeyedRow): Metrics => {
  const { key: _key, ...m } = row;
  return m;
};

const valueOf = (m: Metrics, metric: CompareMetric): number | undefined =>
  metric === "position" ? m.position : m[metric];

/** Round a delta the way the metric itself is rounded. */
const roundDelta = (value: number, metric: CompareMetric): number =>
  metric === "ctr" ? round(value, 4) : metric === "position" ? round(value, 1) : value;

/** By clicks, then impressions: how new and lost keys are ranked whatever the metric. */
const byTraffic = (a: Metrics, b: Metrics): number =>
  b.clicks - a.clicks || b.impressions - a.impressions;

/**
 * Gainers and losers are keys present in both periods, ranked by how much the
 * metric improved or worsened. For position a LOWER number is better, so a
 * position going 8.0 → 3.0 is a gainer with change −5. New and lost keys are
 * ranked by traffic (clicks, then impressions), since a position change from
 * "absent" has no meaning.
 */
export const comparePeriods = (
  current: KeyedRow[],
  previous: KeyedRow[],
  metric: CompareMetric,
  limit: number,
): Comparison => {
  const prevByKey = new Map(previous.map((r) => [r.key, r]));
  const currKeys = new Set(current.map((r) => r.key));
  const changes: ChangeEntry[] = [];
  const added: { key: string; current: Metrics }[] = [];
  let unchanged = 0;

  for (const row of current) {
    const before = prevByKey.get(row.key);
    if (!before) {
      added.push({ key: row.key, current: metricsOf(row) });
      continue;
    }
    const now = valueOf(row, metric);
    const then = valueOf(before, metric);
    if (now === undefined || then === undefined) continue;
    const change = roundDelta(now - then, metric);
    if (change === 0) {
      unchanged += 1;
      continue;
    }
    changes.push({ key: row.key, previous: metricsOf(before), current: metricsOf(row), change });
  }
  const lost = previous
    .filter((r) => !currKeys.has(r.key))
    .map((r) => ({ key: r.key, previous: metricsOf(r) }));

  // "Improvement" in a direction-agnostic sense: positive is good.
  const improvement = (e: ChangeEntry): number => (metric === "position" ? -e.change : e.change);
  const gainers = changes
    .filter((e) => improvement(e) > 0)
    .toSorted((a, b) => improvement(b) - improvement(a));
  const losers = changes
    .filter((e) => improvement(e) < 0)
    .toSorted((a, b) => improvement(a) - improvement(b));

  return {
    gainers: gainers.slice(0, limit),
    losers: losers.slice(0, limit),
    new: added.toSorted((a, b) => byTraffic(a.current, b.current)).slice(0, limit),
    lost: lost.toSorted((a, b) => byTraffic(a.previous, b.previous)).slice(0, limit),
    counts: {
      both: changes.length + unchanged,
      new: added.length,
      lost: lost.length,
      unchanged,
    },
  };
};
