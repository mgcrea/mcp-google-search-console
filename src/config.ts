import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { z } from "zod";

/**
 * One host for both API families. The Webmasters v3 resources (sites, sitemaps,
 * searchAnalytics) live under `/webmasters/v3/`; URL Inspection lives under
 * `/v1/urlInspection/`. Google's reference pages still print
 * `www.googleapis.com/webmasters/v3`, which serves the same resources, but the
 * discovery document's root is this host, and keeping one origin keeps the
 * request tool's origin check to a single comparison. Deliberately not
 * configurable: the bearer token is a Google token, and an overridable base
 * URL is a way to hand it to somebody else.
 */
export const API_BASE_URL = "https://searchconsole.googleapis.com";

/**
 * `webmasters.readonly` for a read-only install, `webmasters` once writes are
 * on (a superset: it also submits and deletes sitemaps). Computed rather than
 * configured, so a read-only install never asks the user to consent to writes.
 */
export const SCOPE_READONLY = "https://www.googleapis.com/auth/webmasters.readonly";
export const SCOPE_MANAGE = "https://www.googleapis.com/auth/webmasters";

/**
 * Asked for alongside the API scope so the token response carries an
 * `id_token` whose `email` claim names the signed-in Google account. That
 * email is the tenant here (rule 11): the same property URL answers with
 * nothing, or with another person's data, depending on who signed in. Google
 * echoes `email` back as `.../auth/userinfo.email` in the granted scope list.
 * These are not required: a login without them still reads Search Console, it
 * just cannot say whose account it is.
 */
export const IDENTITY_SCOPES = ["openid", "email"];
export const SCOPE_EMAIL_ECHO = "https://www.googleapis.com/auth/userinfo.email";

/** Bounds for the tuning values. Out-of-range input is clamped, not fatal. */
const RETRIES = { min: 0, max: 10, def: 3 };
const TIMEOUT = { min: 1_000, max: 600_000, def: 30_000 };

const ConfigSchema = z
  .object({
    clientId: z.string().min(1).optional(),
    clientSecret: z.string().min(1).optional(),
    /** A refresh token supplied from outside (Docker, CI) instead of the token file. */
    refreshToken: z.string().min(1).optional(),
    tokenFile: z.string().min(1),
    allowWrites: z.boolean().default(false),
    maxRetries: z.number().int().min(RETRIES.min).max(RETRIES.max).default(RETRIES.def),
    timeoutMs: z.number().int().min(TIMEOUT.min).max(TIMEOUT.max).default(TIMEOUT.def),
    /**
     * What was wrong with the configuration and what was done about it: a
     * tuning value out of range (clamped), a malformed config file (ignored).
     * Reported by gsc_auth_status and on stderr at startup, never thrown —
     * a throw here exits the server, which the client shows as a bare
     * "Connection closed" with this very message swallowed (rule 2).
     */
    issues: z.array(z.string()).default([]),
  })
  .strict()
  .superRefine((_cfg, _ctx) => {
    // Deliberately NOT an error when no credentials are set. An MCP server that
    // exits on startup shows up in the client as a bare "Connection closed",
    // with stderr swallowed — so the one message that would have explained the
    // problem never reaches anyone. Report it through gsc_auth_status instead.
  });

export type Config = z.infer<typeof ConfigSchema>;

/**
 * `.strict()` on purpose — a typo'd `clientID` must be an error. Silently
 * ignoring an unknown key looks exactly like "that setting had no effect",
 * which is the worst way to learn your credentials came from somewhere else.
 */
const FileSchema = z
  .object({
    clientId: z.string().optional(),
    clientSecret: z.string().optional(),
    refreshToken: z.string().optional(),
    tokenFile: z.string().optional(),
    allowWrites: z.boolean().optional(),
    maxRetries: z.number().optional(),
    timeoutMs: z.number().optional(),
  })
  .strict();

type FileConfig = z.infer<typeof FileSchema>;

/** An unrecognised value is off — the safe direction — and reported. */
const parseBool = (
  name: string,
  value: string | undefined,
  issues: string[],
): boolean | undefined => {
  const t = trimmed(value)?.toLowerCase();
  if (t === undefined) return undefined;
  if (["1", "true", "yes", "on"].includes(t)) return true;
  if (!["0", "false", "no", "off"].includes(t)) {
    issues.push(`${name}="${value}" is not a boolean (use 1 or 0); treated as off.`);
  }
  return false;
};

/**
 * A tuning integer from the environment (a string) or the file (a number).
 * Not a number: the default, reported. Out of range: clamped, reported.
 */
const tuning = (
  name: string,
  raw: string | number | undefined,
  bounds: { min: number; max: number; def: number },
  issues: string[],
): number => {
  if (raw === undefined || (typeof raw === "string" && raw.trim() === "")) return bounds.def;
  const n = typeof raw === "number" ? raw : Number(raw.trim());
  if (!Number.isInteger(n)) {
    issues.push(`${name}="${raw}" is not an integer; using the default ${bounds.def}.`);
    return bounds.def;
  }
  const clamped = Math.min(Math.max(n, bounds.min), bounds.max);
  if (clamped !== n) {
    issues.push(`${name}=${n} is outside ${bounds.min}-${bounds.max}; using ${clamped}.`);
  }
  return clamped;
};

/** Maps "" to undefined, so an empty env var means "unset" rather than "empty". */
const trimmed = (value: string | undefined): string | undefined => {
  const t = value?.trim();
  return t ? t : undefined;
};

export const expandTilde = (path: string): string =>
  path === "~" || path.startsWith("~/") ? join(homedir(), path.slice(1)) : path;

const configDir = (env: NodeJS.ProcessEnv): string => {
  const base = trimmed(env.XDG_CONFIG_HOME) ?? join(homedir(), ".config");
  return join(expandTilde(base), "google-search-console");
};

export const resolveConfigPath = (env: NodeJS.ProcessEnv = process.env): string => {
  const explicit = trimmed(env.GSC_CONFIG);
  return explicit ? expandTilde(explicit) : join(configDir(env), "config.json");
};

export const warnIfGroupReadable = (
  path: string,
  logger?: { warn?(...args: unknown[]): void },
): void => {
  if (process.platform === "win32") return; // mode bits mean nothing here
  try {
    if (statSync(path).mode & 0o077) {
      logger?.warn?.(`${path} is readable by other users. Run: chmod 600 ${path}`);
    }
  } catch {
    /* a missing file is fine */
  }
};

const readConfigFile = (path: string): FileConfig => {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw new Error(`Could not read the config file ${path}: ${(err as Error).message}`, {
      cause: err,
    });
  }
  warnIfGroupReadable(path, {
    warn: (...a) => process.stderr.write(`[google-search-console-mcp] ${a.join(" ")}\n`),
  });
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`The config file ${path} is not valid JSON.`);
  }
  const result = FileSchema.safeParse(parsed);
  if (!result.success) {
    const issues = result.error.issues
      .map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
      .join("; ");
    throw new Error(`The config file ${path} is invalid: ${issues}`);
  }
  return result.data;
};

/**
 * Environment first, config file second, **per field** — not whole-source.
 * Docker and CI inject the environment and must keep working untouched, while
 * a one-off `GSC_ALLOW_WRITES=0` still has to override a file that says
 * `true`. Merging field by field is the only rule that gives both.
 *
 * Never throws. A malformed config file (bad JSON, an unknown key such as a
 * typo'd `clientID`, a wrong type) is ignored WHOLE — not field by field, so a
 * half-read file cannot quietly mix with the environment — and reported in
 * `issues`. Ignoring it can only remove credentials or turn writes off, both
 * safe directions; the server then starts with the auth tools and says why.
 */
export const loadConfig = (
  env: NodeJS.ProcessEnv = process.env,
  configPath: string = resolveConfigPath(env),
): Config => {
  const issues: string[] = [];
  let file: FileConfig = {};
  try {
    file = readConfigFile(configPath);
  } catch (err) {
    issues.push(
      `${err instanceof Error ? err.message : String(err)} The whole file was ignored; fix it and restart.`,
    );
  }
  const tokenFile =
    trimmed(env.GSC_TOKEN_FILE) ?? trimmed(file.tokenFile) ?? join(configDir(env), "tokens.json");
  return ConfigSchema.parse({
    clientId: trimmed(env.GSC_CLIENT_ID) ?? trimmed(file.clientId),
    clientSecret: trimmed(env.GSC_CLIENT_SECRET) ?? trimmed(file.clientSecret),
    refreshToken: trimmed(env.GSC_REFRESH_TOKEN) ?? trimmed(file.refreshToken),
    tokenFile: expandTilde(tokenFile),
    allowWrites: parseBool("GSC_ALLOW_WRITES", env.GSC_ALLOW_WRITES, issues) ?? file.allowWrites,
    maxRetries: tuning(
      trimmed(env.GSC_MAX_RETRIES) !== undefined ? "GSC_MAX_RETRIES" : "maxRetries (config file)",
      trimmed(env.GSC_MAX_RETRIES) ?? file.maxRetries,
      RETRIES,
      issues,
    ),
    timeoutMs: tuning(
      trimmed(env.GSC_TIMEOUT_MS) !== undefined ? "GSC_TIMEOUT_MS" : "timeoutMs (config file)",
      trimmed(env.GSC_TIMEOUT_MS) ?? file.timeoutMs,
      TIMEOUT,
      issues,
    ),
    issues,
  });
};

/**
 * The last line of defence for rule 2: loadConfig() is written not to throw,
 * but if it ever does (a bug, an unreadable HOME), start from the defaults —
 * no credentials, writes off — and carry the error as an issue, so the server
 * still connects and gsc_auth_status can say what went wrong.
 */
export const loadConfigSafely = (
  env: NodeJS.ProcessEnv = process.env,
  configPath?: string,
): Config => {
  try {
    return loadConfig(env, configPath ?? resolveConfigPath(env));
  } catch (err) {
    return ConfigSchema.parse({
      tokenFile: join(homedir(), ".config", "google-search-console", "tokens.json"),
      issues: [
        `The configuration could not be loaded (${err instanceof Error ? err.message : String(err)}); ` +
          "started with defaults: no credentials, writes off.",
      ],
    });
  }
};

/** An OAuth client is the minimum: without it there is no way to get or refresh a token. */
export const isConfigured = (config: Config): boolean =>
  Boolean(config.clientId) && Boolean(config.clientSecret);

/** The API scope this install needs. A login without it is stale. */
export const requiredScopes = (config: Config): string[] =>
  config.allowWrites ? [SCOPE_MANAGE] : [SCOPE_READONLY];

/** What a login asks Google for: the API scope plus the identity scopes. */
export const requestedScopes = (config: Config): string[] => [
  ...requiredScopes(config),
  ...IDENTITY_SCOPES,
];

/** `webmasters` is a superset of `webmasters.readonly`, so it satisfies a read-only install. */
export const scopesSatisfy = (granted: string[], required: string[]): string[] =>
  required.filter(
    (scope) =>
      !granted.includes(scope) && !(scope === SCOPE_READONLY && granted.includes(SCOPE_MANAGE)),
  );

/** Returned by gsc_auth_status and printed to stderr at startup. */
export const setupInstructions = (config: Config): string[] =>
  isConfigured(config)
    ? []
    : [
        "1. Create a Google Cloud project: https://console.cloud.google.com/projectcreate — a dedicated " +
          'one (e.g. "mcp-search-console") is best, because the consent screen shows its app name.',
        "2. Enable the Google Search Console API in it: https://console.cloud.google.com/apis/library/searchconsole.googleapis.com",
        "3. Configure the OAuth consent screen (Google Auth Platform → Branding, Audience = External). " +
          "Then Audience → Publish app: while the app is in Testing, Google expires refresh tokens after 7 days. " +
          "An unverified app in production is fine for your own account — you click past one warning at login.",
        "4. Create an OAuth client (Google Auth Platform → Clients → Create client), Application type = Desktop app. " +
          "No redirect URI is needed: Desktop clients accept any loopback port.",
        "5. Set GSC_CLIENT_ID and GSC_CLIENT_SECRET to its values, restart the server, then call gsc_auth_login.",
        "Sign in with a Google account that has access to the property in Search Console " +
          "(https://search.google.com/search-console → Settings → Users and permissions).",
        "Submitting or deleting sitemaps also needs GSC_ALLOW_WRITES=1 — without it those tools are not registered at all.",
      ];
