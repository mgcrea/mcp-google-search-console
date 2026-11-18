// Search Console dates are calendar days in Pacific time (America/Los_Angeles),
// not UTC and not the caller's zone. Data lags 2-3 days and is kept 16 months.

export const PACIFIC = "America/Los_Angeles";

/** Default window: 28 days, ending 3 days ago, the freshest range that is reliably final. */
export const DEFAULT_LAG_DAYS = 3;
export const DEFAULT_WINDOW_DAYS = 28;
/** About 16 months: older start dates return nothing. */
export const RETENTION_DAYS = 486;
/** Hourly data (dataState hourly_all) reaches back about 10 days, and includes today. */
export const HOURLY_WINDOW_DAYS = 10;

export const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Today's calendar date in Pacific time, as YYYY-MM-DD. */
export const pacificToday = (now: Date = new Date()): string =>
  // en-CA formats as YYYY-MM-DD.
  new Intl.DateTimeFormat("en-CA", {
    timeZone: PACIFIC,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);

/** Calendar arithmetic on YYYY-MM-DD, done in UTC so no DST edge can shift a day. */
export const addDays = (date: string, days: number): string => {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
};

/** Inclusive length of a range in days. */
export const daysBetween = (start: string, end: string): number =>
  Math.round((Date.parse(`${end}T00:00:00Z`) - Date.parse(`${start}T00:00:00Z`)) / 86_400_000) + 1;

export const isRealDate = (date: string): boolean =>
  DATE_RE.test(date) && new Date(`${date}T00:00:00Z`).toISOString().slice(0, 10) === date;

export type DateRange = { start_date: string; end_date: string };

export const defaultRange = (now: Date = new Date()): DateRange => {
  const end = addDays(pacificToday(now), -DEFAULT_LAG_DAYS);
  return { start_date: addDays(end, -(DEFAULT_WINDOW_DAYS - 1)), end_date: end };
};

/** The same-length window ending the day before `range` starts. */
export const previousRange = (range: DateRange): DateRange => {
  const length = daysBetween(range.start_date, range.end_date);
  const end = addDays(range.start_date, -1);
  return { start_date: addDays(end, -(length - 1)), end_date: end };
};

/**
 * Fill in defaults and validate. Either date alone is allowed: a lone end_date
 * gets a window of the default length ending there, a lone start_date runs to
 * the default end (or to itself, if it is later). The default end is 3 days
 * ago for finalized data, and today when fresh data was asked for (`all`,
 * `hourly_all`); the default length is 28 days, or 10 for hourly. Returns
 * warnings (old start, too-fresh end) rather than refusing, because Google is
 * the authority on what it still has.
 */
export const resolveRange = (
  input: { start_date?: string | undefined; end_date?: string | undefined },
  now: Date = new Date(),
  opts: { dataState?: string | undefined } = {},
): { range: DateRange; warnings: string[] } => {
  const hourly = opts.dataState === "hourly_all";
  const fresh = opts.dataState === "all" || hourly;
  const today = pacificToday(now);
  const window = hourly ? HOURLY_WINDOW_DAYS : DEFAULT_WINDOW_DAYS;
  const defaultEnd = fresh ? today : addDays(today, -DEFAULT_LAG_DAYS);
  for (const [name, value] of [
    ["start_date", input.start_date],
    ["end_date", input.end_date],
  ] as const) {
    if (value !== undefined && !isRealDate(value)) {
      throw new RangeError(`${name} "${value}" is not a real YYYY-MM-DD date.`);
    }
  }
  const end_date =
    input.end_date ??
    (input.start_date && input.start_date > defaultEnd ? input.start_date : defaultEnd);
  const start_date = input.start_date ?? addDays(end_date, -(window - 1));
  if (start_date > end_date) {
    throw new RangeError(`start_date ${start_date} is after end_date ${end_date}.`);
  }
  return {
    range: { start_date, end_date },
    warnings: rangeWarnings({ start_date, end_date }, now, opts),
  };
};

/** What Google will not have for a range: past retention, too fresh, past the hourly window. */
export const rangeWarnings = (
  range: DateRange,
  now: Date = new Date(),
  opts: { dataState?: string | undefined } = {},
): string[] => {
  const hourly = opts.dataState === "hourly_all";
  const fresh = opts.dataState === "all" || hourly;
  const today = pacificToday(now);
  const warnings: string[] = [];
  if (range.start_date < addDays(today, -RETENTION_DAYS)) {
    warnings.push(
      `start_date ${range.start_date} is older than Search Console's ~16-month retention; the earliest days will be empty.`,
    );
  }
  if (!fresh && range.end_date > addDays(today, -2)) {
    warnings.push(
      `end_date ${range.end_date} is within the last 2 days (Pacific): that data is incomplete or absent with data_state "final".`,
    );
  }
  if (hourly && range.start_date < addDays(today, -(HOURLY_WINDOW_DAYS + 2))) {
    warnings.push(
      `Hourly data reaches back only about ${HOURLY_WINDOW_DAYS} days; hours before that will be missing.`,
    );
  }
  return warnings;
};

/**
 * The baseline for a comparison. Omitted: the same-length window just before
 * `current`. Half given: the missing bound is filled so the baseline has the
 * same length as `current` — a 7-day period compared against a 28-day one
 * would show every key as a loser. Refuses a baseline that overlaps.
 */
export const resolvePrevious = (
  current: DateRange,
  input: { start_date?: string | undefined; end_date?: string | undefined } | undefined,
  now: Date = new Date(),
): { range: DateRange; warnings: string[] } => {
  const length = daysBetween(current.start_date, current.end_date);
  let range: DateRange;
  if (!input || (input.start_date === undefined && input.end_date === undefined)) {
    range = previousRange(current);
  } else {
    for (const [name, value] of [
      ["previous.start_date", input.start_date],
      ["previous.end_date", input.end_date],
    ] as const) {
      if (value !== undefined && !isRealDate(value)) {
        throw new RangeError(`${name} "${value}" is not a real YYYY-MM-DD date.`);
      }
    }
    const start_date = input.start_date ?? addDays(input.end_date as string, -(length - 1));
    const end_date = input.end_date ?? addDays(start_date, length - 1);
    range = { start_date, end_date };
  }
  if (range.start_date > range.end_date) {
    throw new RangeError(
      `previous.start_date ${range.start_date} is after previous.end_date ${range.end_date}.`,
    );
  }
  if (range.end_date >= current.start_date && range.start_date <= current.end_date) {
    throw new RangeError(
      `The previous period ${range.start_date}..${range.end_date} overlaps the current one ` +
        `${current.start_date}..${current.end_date}. Pick a baseline that ends before ${current.start_date}.`,
    );
  }
  return { range, warnings: rangeWarnings(range, now) };
};
