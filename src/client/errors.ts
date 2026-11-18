export class GscApiError extends Error {
  // `string`, not the literal, so a subclass can override it.
  override readonly name: string = "GscApiError";
  readonly status: number;
  /** Google's machine-readable reason, e.g. `forbidden`, `quotaExceeded`. */
  readonly reason: string | undefined;
  /**
   * What to do about it, kept separate from `message`: the message says what
   * happened, the remedy is the half a model should act on, and fail() lifts it
   * to a top-level field so it is not buried inside the upstream envelope.
   */
  readonly remedy: string | undefined;
  readonly errors: unknown;

  constructor(
    message: string,
    opts: { status: number; reason?: string; remedy?: string; errors?: unknown },
  ) {
    super(message);
    this.status = opts.status;
    this.reason = opts.reason;
    this.remedy = opts.remedy;
    this.errors = opts.errors;
  }
}

/** Thrown when a write path is reached while GSC_ALLOW_WRITES is off. */
export class WritesDisabledError extends Error {
  override readonly name = "WritesDisabledError";

  constructor(what: string) {
    super(
      `${what} is a write operation, but writes are disabled. ` +
        `Set GSC_ALLOW_WRITES=1 to enable mutating tools.`,
    );
  }
}

/**
 * A local precondition failed before anything was sent: an unknown property, a
 * URL outside it, a missing login. Carries a remedy like an API error does.
 */
export class PreconditionError extends Error {
  override readonly name: string = "PreconditionError";
  readonly remedy: string | undefined;
  readonly details: Record<string, unknown> | undefined;

  constructor(message: string, opts: { remedy?: string; details?: Record<string, unknown> } = {}) {
    super(message);
    this.remedy = opts.remedy;
    this.details = opts.details;
  }
}

/** No usable token: never logged in, logged out, or the refresh token was revoked. */
export class SignInRequiredError extends PreconditionError {
  override readonly name = "SignInRequiredError";
  constructor(reason: string) {
    super(`Not signed in to Google Search Console: ${reason}.`, {
      remedy:
        "Call gsc_auth_login (it opens a browser for Google consent), then retry. " +
        "gsc_auth_status shows the current state.",
    });
  }
}

const ENABLE_API =
  "The Google Search Console API is not enabled in the Google Cloud project that owns this OAuth " +
  "client. Enable it at https://console.cloud.google.com/apis/library/searchconsole.googleapis.com, " +
  "wait a minute, and retry.";

const SCOPE_MISSING =
  "The token lacks the scope this call needs. If you just turned on GSC_ALLOW_WRITES, call " +
  "gsc_auth_login again to grant the `webmasters` scope.";

/**
 * Google's error envelope is `{error: {code, message, status, errors: [{reason,
 * domain, message}], details: [{reason}]}}`. The `reason` is the stable part;
 * the message wording drifts. Remedies are keyed on it. Quota reasons are
 * handled separately in quotaRemedy(), because the right advice depends on
 * which API family was called.
 */
const REMEDIES: Record<string, string> = {
  accessNotConfigured: ENABLE_API,
  SERVICE_DISABLED: ENABLE_API,
  insufficientPermissions: SCOPE_MISSING,
  ACCESS_TOKEN_SCOPE_INSUFFICIENT: SCOPE_MISSING,
  authError: "The access token was rejected. Call gsc_auth_login to sign in again.",
  notFound:
    "Nothing at that path. For a sitemap, gsc_list_sitemaps lists what is submitted; for a property, " +
    "gsc_list_sites lists what this account can read.",
};

const QUOTA_REASONS = new Set([
  "quotaExceeded",
  "rateLimitExceeded",
  "userRateLimitExceeded",
  "dailyLimitExceeded",
  "RATE_LIMIT_EXCEEDED",
  "RESOURCE_EXHAUSTED",
]);

export const isQuotaReason = (reason: string | undefined): boolean =>
  reason !== undefined && QUOTA_REASONS.has(reason);

/** Quota advice per API family, from developers.google.com/webmaster-tools/limits. */
export const quotaRemedy = (path: string): string => {
  if (path.includes("/urlInspection/")) {
    return (
      "URL Inspection quota is 2,000 inspections per day and 600 per minute, per property. A per-minute " +
      "limit clears within a minute; the daily one resets at midnight Pacific time. Inspect fewer URLs, " +
      "or spread them over days."
    );
  }
  if (path.includes("/searchAnalytics/")) {
    return (
      "Search Analytics quota is 1,200 queries per minute per property and per user, plus short-term " +
      "(10-minute) and daily load quotas. Load is what grouping or filtering by page or query and long " +
      "date ranges cost. When a load quota is exceeded, wait about 15 minutes, then retry with fewer " +
      "dimensions, a shorter range, or a smaller row_limit."
    );
  }
  return "Search Console allows 20 queries per second and 200 per minute per user for this resource. Wait a minute and retry.";
};

/**
 * The remedy for a 403 with no better reason: almost always the signed-in
 * account has no access to the property. Names the account, since a login
 * with the wrong Google account is the usual cause.
 */
export const permissionRemedy = (account: string | undefined): string =>
  `The signed-in Google account${account ? ` (${account})` : ""} does not have access to this ` +
  "property, or the property URL is not exactly as Search Console lists it (http vs https, www, and " +
  "the trailing slash all make a different property). Call gsc_list_sites to see what this account " +
  "can read. To grant access, an owner adds the account under Search Console → Settings → Users and " +
  "permissions; or call gsc_auth_login and sign in with the account that has access.";

export const remedyForReason = (reason: string | undefined): string | undefined =>
  reason === undefined ? undefined : REMEDIES[reason];

type GoogleErrorItem = { reason?: unknown; message?: unknown; domain?: unknown };
type GoogleErrorEnvelope = {
  error?: {
    code?: unknown;
    message?: unknown;
    status?: unknown;
    errors?: GoogleErrorItem[];
    details?: { reason?: unknown }[];
  };
};

/** Pull `{message, reason, status}` out of Google's envelope, tolerating anything else. */
export const parseGoogleError = (
  body: unknown,
): {
  message: string | undefined;
  reason: string | undefined;
  status: string | undefined;
  errors: unknown;
} => {
  if (typeof body !== "object" || body === null) {
    return { message: undefined, reason: undefined, status: undefined, errors: body };
  }
  const err = (body as GoogleErrorEnvelope).error;
  if (typeof err !== "object" || err === null) {
    return { message: undefined, reason: undefined, status: undefined, errors: body };
  }
  const first = Array.isArray(err.errors) ? err.errors[0] : undefined;
  const detailReason = Array.isArray(err.details)
    ? err.details.find((d) => typeof d?.reason === "string")?.reason
    : undefined;
  const reason =
    (typeof first?.reason === "string" ? first.reason : undefined) ??
    (typeof detailReason === "string" ? detailReason : undefined);
  return {
    message: typeof err.message === "string" ? err.message : undefined,
    reason,
    status: typeof err.status === "string" ? err.status : undefined,
    // The item list is the useful part; the rest restates the HTTP status.
    errors: Array.isArray(err.errors) ? err.errors : err,
  };
};
