import { McpServer } from "@modelcontextprotocol/server";

import { createAuthController, type AuthController } from "#/auth/controller";
import { openInBrowser, type OpenResult } from "#/auth/open";
import { BUILD_INFO } from "#/build-info";
import { oauthTokenProvider, type Logger, type TokenProvider } from "#/client/auth";
import { SignInRequiredError } from "#/client/errors";
import { GscClient } from "#/client/gsc";
import { createOAuthClient, type OAuthClient } from "#/client/oauth";
import {
  createFileTokenStore,
  createMemoryTokenStore,
  TOKEN_FILE_VERSION,
  type TokenStore,
} from "#/client/tokens";
import { API_BASE_URL, isConfigured, requiredScopes, type Config } from "#/config";
import { registerTools } from "#/tools/index";

export const SERVER_NAME = BUILD_INFO.name;
export const SERVER_VERSION = BUILD_INFO.version;
export const USER_AGENT = `mcp-google-search-console-js/${BUILD_INFO.version}`;

export type CreateServerOptions = {
  config: Config;
  fetch?: typeof fetch;
  logger?: Logger;
  /** Override the token provider (tests). */
  tokenProvider?: TokenProvider;
  /** Override the token store (tests). */
  tokenStore?: TokenStore;
  /** Override how the consent URL is opened (tests). */
  openBrowser?: (url: string) => Promise<OpenResult>;
  /** Override the API host (tests against a local server). Not exposed as config on purpose. */
  apiBaseUrl?: string;
  /** Override the retry backoff (tests). */
  retryBackoff?: (attempt: number) => number;
  /** Override "now" for date defaults (tests). */
  now?: () => Date;
};

export type CreatedServer = {
  server: McpServer;
  client: GscClient;
  auth: AuthController;
};

/** When nothing is configured: every call says what to set up. */
const unconfiguredProvider: TokenProvider = {
  getToken: async () => {
    throw new SignInRequiredError("no OAuth client is configured (see gsc_auth_status)");
  },
  invalidate: () => {},
  refreshable: false,
  describe: () => ({ signedIn: false, reason: "no OAuth client is configured" }),
};

const makeStore = (config: Config, logger: Logger | undefined): TokenStore => {
  if (!config.refreshToken) return createFileTokenStore(config.tokenFile, logger);
  // GSC_REFRESH_TOKEN: memory only, so a read-only container works. Scopes are
  // unknown until the first refresh reports them; assume what this install
  // needs rather than refusing before Google has had a say. The account email
  // arrives with the first refresh's id_token, if the token was granted with
  // `openid email`.
  return createMemoryTokenStore({
    version: TOKEN_FILE_VERSION,
    clientId: config.clientId ?? "",
    scopes: requiredScopes(config),
    refreshToken: config.refreshToken,
    expiresAt: 0,
    obtainedAt: Date.now(),
  });
};

/**
 * A pure factory: no process.env, no stdio. `cli.ts` owns process concerns;
 * this takes everything as arguments so tests can drive real tools through the
 * real SDK against a mocked fetch.
 */
export const createServer = (opts: CreateServerOptions): CreatedServer => {
  const { config } = opts;
  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION });
  const fetchImpl = opts.fetch ?? fetch;

  const store = opts.tokenStore ?? makeStore(config, opts.logger);
  const oauth: OAuthClient | undefined = isConfigured(config)
    ? createOAuthClient(config, fetchImpl)
    : undefined;
  const tokenProvider =
    opts.tokenProvider ??
    (oauth
      ? oauthTokenProvider({
          store,
          oauth,
          clientId: config.clientId as string,
          requiredScopes: requiredScopes(config),
          logger: opts.logger,
        })
      : unconfiguredProvider);

  const client = new GscClient({
    baseUrl: opts.apiBaseUrl ?? API_BASE_URL,
    tokenProvider,
    maxRetries: config.maxRetries,
    timeoutMs: config.timeoutMs,
    userAgent: USER_AGENT,
    // Read per call: a login in another editor window rewrites the token file,
    // and the file store notices the new mtime.
    account: () => {
      const status = tokenProvider.describe();
      return (status.signedIn ? status.email : undefined) ?? store.read()?.email;
    },
    fetch: fetchImpl,
    ...(opts.logger ? { logger: opts.logger } : {}),
    ...(opts.retryBackoff ? { backoff: opts.retryBackoff } : {}),
  });

  const auth = createAuthController({
    config,
    store,
    oauth,
    tokenProvider,
    client,
    openBrowser: opts.openBrowser ?? openInBrowser,
    logger: opts.logger,
  });

  registerTools(server, client, {
    config,
    allowWrites: config.allowWrites,
    hasCredentials: isConfigured(config),
    auth,
    now: opts.now ?? (() => new Date()),
  });

  return { server, client, auth };
};
