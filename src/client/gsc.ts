import type { Logger, TokenProvider } from "#/client/auth";
import {
  GscApiError,
  isQuotaReason,
  parseGoogleError,
  permissionRemedy,
  PreconditionError,
  quotaRemedy,
  remedyForReason,
} from "#/client/errors";
import { resolveSite, type Resolution, type SiteEntry } from "#/sites/resolve";

export type Query = Record<string, string | number | boolean | undefined>;

export const backoffMs = (attempt: number): number => Math.min(1000 * 2 ** attempt, 8000);

export const retryAfterMs = (res: Response): number | undefined => {
  const header = res.headers.get("Retry-After");
  if (header === null) return undefined;
  const seconds = Number(header);
  return Number.isFinite(seconds) ? Math.max(seconds, 0) * 1000 : undefined;
};

/**
 * The longest Retry-After honoured in-process. A tool call blocked for longer
 * than this outlives the client's request timeout, so a longer ask fails at
 * once with the wait in the remedy instead (review 2026-11-18: a 503 with
 * Retry-After: 3600 hung the call for an hour).
 */
export const MAX_RETRY_AFTER_MS = 30_000;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export const parseBody = (text: string): unknown => {
  if (!text) return undefined;
  // A proxy's 502 page is HTML; parsing it must not hide the status.
  try {
    return JSON.parse(text);
  } catch {
    return text.slice(0, 500);
  }
};

/** The property segment of a Webmasters v3 path. `sc-domain:` and `https://` both need encoding. */
export const sitePath = (siteUrl: string): string =>
  `/webmasters/v3/sites/${encodeURIComponent(siteUrl)}`;

/**
 * POSTs that only read. searchAnalytics.query and urlInspection.index.inspect
 * use POST to carry a body, but change nothing, so repeating one after a 5xx
 * is safe. Every other POST might have committed before the 5xx came back.
 */
const SEARCH_ANALYTICS = /\/searchAnalytics\/query$/;
const READ_ONLY_POST = [SEARCH_ANALYTICS, /\/urlInspection\/index:inspect$/];

/**
 * Retry only on what Google documents as transient. A 403 is usually final
 * (`forbidden`, `quotaExceeded`), but `rateLimitExceeded` and
 * `userRateLimitExceeded` arrive as 403 too and do clear on their own.
 */
export const isTransient = (status: number, body: unknown): boolean => {
  if (status === 429 || status >= 500) return true;
  if (status === 403) {
    const { reason } = parseGoogleError(body);
    return reason === "rateLimitExceeded" || reason === "userRateLimitExceeded";
  }
  return false;
};

export type GscClientOptions = {
  baseUrl: string;
  tokenProvider: TokenProvider;
  maxRetries: number;
  timeoutMs: number;
  userAgent: string;
  /** The signed-in account's email, for responses and remedies. */
  account: () => string | undefined;
  fetch?: typeof fetch;
  logger?: Logger;
  /** Override the retry backoff (tests). */
  backoff?: (attempt: number) => number;
  /** How long sites.list is trusted for resolution. */
  sitesTtlMs?: number;
  now?: () => number;
};

export class GscClient {
  readonly baseUrl: string;
  readonly tokens: TokenProvider;
  private readonly maxRetries: number;
  private readonly timeoutMs: number;
  private readonly userAgent: string;
  private readonly fetchImpl: typeof fetch;
  private readonly logger: Logger | undefined;
  private readonly backoff: (attempt: number) => number;
  private readonly sitesTtlMs: number;
  private readonly now: () => number;
  private readonly accountFn: () => string | undefined;
  private sitesCache: { at: number; promise: Promise<SiteEntry[]> } | undefined;

  constructor(opts: GscClientOptions) {
    this.baseUrl = opts.baseUrl.replace(/\/+$/, "");
    this.tokens = opts.tokenProvider;
    this.maxRetries = opts.maxRetries;
    this.timeoutMs = opts.timeoutMs;
    this.userAgent = opts.userAgent;
    this.fetchImpl = opts.fetch ?? fetch;
    this.logger = opts.logger;
    this.backoff = opts.backoff ?? backoffMs;
    this.sitesTtlMs = opts.sitesTtlMs ?? 5 * 60_000;
    this.now = opts.now ?? Date.now;
    this.accountFn = opts.account;
  }

  /** The signed-in Google account, or undefined when the login did not include `email`. */
  account(): string | undefined {
    return this.accountFn();
  }

  get<T = unknown>(path: string, query?: Query): Promise<T> {
    return this.request<T>("GET", path, { query });
  }

  async request<T = unknown>(
    method: string,
    path: string,
    opts: { query?: Query; body?: unknown } = {},
  ): Promise<T> {
    const url = new URL(`${this.baseUrl}${path}`);
    for (const [k, v] of Object.entries(opts.query ?? {})) {
      if (v !== undefined) url.searchParams.set(k, String(v));
    }

    let refreshed = false;
    // Set once a 5xx came back: only then can a later 404 on a DELETE mean the
    // earlier attempt went through. A 429 or rate-limit 403 is refused before
    // anything happens, so a 404 after one of those is a genuine "no such sitemap".
    let ambiguous = false;
    for (let attempt = 0; ;) {
      const token = await this.tokens.getToken();
      this.logger?.debug?.(`${method} ${url.pathname} (attempt ${attempt + 1})`);
      const res = await this.fetchImpl(url, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          "User-Agent": this.userAgent,
          Accept: "application/json",
          ...(opts.body !== undefined ? { "Content-Type": "application/json" } : {}),
        },
        ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
        signal: AbortSignal.timeout(this.timeoutMs),
      });

      // An expired access token is the one retryable auth failure, and only
      // once: a second 401 means the fresh token is rejected too.
      if (res.status === 401 && this.tokens.refreshable && !refreshed) {
        this.logger?.warn?.("HTTP 401 — refreshing token and retrying");
        await res.body?.cancel();
        this.tokens.invalidate();
        refreshed = true;
        continue;
      }

      const parsed = parseBody(await res.text());
      // A DELETE retried after a 5xx that had in fact gone through finds the
      // sitemap gone. That is the outcome the caller asked for, not a failure.
      if (method === "DELETE" && ambiguous && res.status === 404) return undefined as T;
      if (
        !res.ok &&
        this.retryable(method, path, res.status, parsed) &&
        attempt < this.maxRetries
      ) {
        const asked = retryAfterMs(res);
        if (asked !== undefined && asked > MAX_RETRY_AFTER_MS) {
          const err = this.apiError(`${method} ${url.pathname}`, path, res, parsed);
          throw new GscApiError(err.message, {
            status: err.status,
            ...(err.reason ? { reason: err.reason } : {}),
            remedy:
              `Google asked to wait ${Math.round(asked / 1000)}s before retrying (Retry-After). ` +
              (err.remedy ?? ""),
            errors: err.errors,
          });
        }
        if (res.status >= 500) ambiguous = true;
        const delay = asked ?? this.backoff(attempt);
        this.logger?.warn?.(`HTTP ${res.status} — retrying in ${delay}ms`);
        await sleep(delay);
        attempt += 1;
        continue;
      }
      if (!res.ok) throw this.apiError(`${method} ${url.pathname}`, path, res, parsed);
      return parsed as T;
    }
  }

  /**
   * A 5xx can arrive after a write committed, so only requests that are safe
   * to repeat retry on it: GET, PUT (sitemap submit is idempotent), DELETE
   * (a repeat finds it gone, handled above), and the two read-only POSTs. Any
   * other POST retries only on a rate limit, which Google answers before doing
   * anything.
   */
  private retryable(method: string, path: string, status: number, body: unknown): boolean {
    if (!isTransient(status, body)) return false;
    // A search analytics 429 is almost always the 10-minute or daily load
    // quota, which clears in ~15 minutes, not seconds: a retry a few seconds
    // later only spends more of it and delays the remedy.
    if (status === 429 && SEARCH_ANALYTICS.test(path)) return false;
    if (method !== "POST") return true;
    if (READ_ONLY_POST.some((re) => re.test(path))) return true;
    return status === 429 || status === 403;
  }

  /** Turn a non-2xx response into a GscApiError whose remedy fits the API family called. */
  private apiError(
    what: string,
    path: string,
    res: { status: number },
    body: unknown,
  ): GscApiError {
    const { message, reason, status } = parseGoogleError(body);
    const key = reason ?? status;
    let remedy = remedyForReason(key);
    if (!remedy && (res.status === 429 || isQuotaReason(key))) remedy = quotaRemedy(path);
    if (!remedy && res.status === 403) remedy = permissionRemedy(this.account());
    if (!remedy && res.status === 401) {
      remedy = "The access token was rejected. Call gsc_auth_login to sign in again.";
    }
    return new GscApiError(
      `${what} failed: HTTP ${res.status}${key ? ` ${key}` : ""}${message ? ` — ${message}` : ""}`,
      {
        status: res.status,
        ...(key ? { reason: key } : {}),
        ...(remedy ? { remedy } : {}),
        errors: parseGoogleError(body).errors,
      },
    );
  }

  /**
   * Every property the signed-in account can see, cached for a few minutes:
   * every data tool resolves its `site` against this list, and refetching it
   * per call would spend the 200-per-minute budget on bookkeeping. A failure
   * is not cached, or one transient error would stick.
   */
  listSites(opts: { fresh?: boolean } = {}): Promise<SiteEntry[]> {
    const cached = this.sitesCache;
    if (!opts.fresh && cached && this.now() - cached.at < this.sitesTtlMs) return cached.promise;
    const promise = this.get<{ siteEntry?: SiteEntry[] }>("/webmasters/v3/sites").then(
      (res) => res.siteEntry ?? [],
    );
    const entry = { at: this.now(), promise };
    this.sitesCache = entry;
    promise.catch(() => {
      if (this.sitesCache === entry) this.sitesCache = undefined;
    });
    return promise;
  }

  /** Forget the cached property list, after a login or logout. */
  resetIdentity(): void {
    this.sitesCache = undefined;
  }

  /**
   * Resolve a `site` argument to a property (see sites/resolve.ts). A miss
   * against a cached list refetches once, so a property added a minute ago is
   * found without a restart.
   */
  async resolveSite(input: string): Promise<Resolution> {
    // Only a list that came from the cache can be stale enough to retry.
    const cached = this.sitesCache;
    const wasCached = cached !== undefined && this.now() - cached.at < this.sitesTtlMs;
    let resolution: Resolution;
    try {
      resolution = resolveSite(input, await this.listSites());
    } catch (err) {
      if (!(err instanceof PreconditionError) || !wasCached) throw err;
      resolution = resolveSite(input, await this.listSites({ fresh: true }));
    }
    if (resolution.permissionLevel === "siteUnverifiedUser") {
      throw new PreconditionError(
        `The signed-in account is listed on ${resolution.siteUrl} but not verified for it ` +
          "(siteUnverifiedUser), so Search Console returns no data.",
        {
          remedy:
            "Verify ownership in Search Console (https://search.google.com/search-console), or have an " +
            "owner add this account under Settings → Users and permissions.",
        },
      );
    }
    return resolution;
  }
}
