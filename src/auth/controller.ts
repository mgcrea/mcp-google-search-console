import type { OpenResult } from "#/auth/open";
import type { Logger, TokenProvider } from "#/client/auth";
import { PreconditionError } from "#/client/errors";
import type { GscClient } from "#/client/gsc";
import { startLogin, type OAuthClient, type PendingLogin } from "#/client/oauth";
import type { StoredTokens, TokenStore } from "#/client/tokens";
import type { Config } from "#/config";

export type LoginOutcome =
  | { signedIn: true; tokens: StoredTokens }
  | {
      signedIn: false;
      pending: true;
      authorizeUrl: string;
      browser: OpenResult;
    };

/**
 * Owns the login lifecycle, so the tools stay thin: at most one pending login
 * at a time, and every change of identity drops the client's cached property list.
 */
export type AuthController = {
  readonly tokenProvider: TokenProvider;
  readonly store: TokenStore;
  /** The authorize URL of a login still waiting for its browser half. */
  pendingUrl(): string | undefined;
  /** The error that ended the last login, if it failed. */
  lastError(): string | undefined;
  login(opts: { open: boolean; waitMs: number }): Promise<LoginOutcome>;
  logout(): Promise<{ hadLogin: boolean; revoked: boolean }>;
};

export const createAuthController = (opts: {
  config: Config;
  store: TokenStore;
  oauth: OAuthClient | undefined;
  tokenProvider: TokenProvider;
  client: GscClient;
  openBrowser: (url: string) => Promise<OpenResult>;
  logger?: Logger | undefined;
  loginTimeoutMs?: number;
}): AuthController => {
  let pending: PendingLogin | undefined;
  let lastError: string | undefined;
  /**
   * Bumped by every login and logout. startLogin() awaits a listener before
   * `pending` is set, so two overlapping logins (or a logout in that gap)
   * would otherwise each miss the other, leaving a listener nobody supervises
   * (review 2026-11-18). A login whose generation is stale cancels itself.
   */
  let generation = 0;

  return {
    tokenProvider: opts.tokenProvider,
    store: opts.store,
    pendingUrl: () => pending?.authorizeUrl,
    lastError: () => lastError,

    async login({ open, waitMs }) {
      if (!opts.oauth) {
        throw new PreconditionError(
          "No OAuth client is configured, so there is nothing to log in to.",
          {
            remedy:
              "Call gsc_auth_status for the setup steps (GSC_CLIENT_ID and GSC_CLIENT_SECRET).",
          },
        );
      }
      const mine = ++generation;
      const superseded = pending;
      pending = undefined;
      superseded?.cancel();
      lastError = undefined;
      const login = await startLogin({
        config: opts.config,
        store: opts.store,
        oauth: opts.oauth,
        ...(opts.logger ? { logger: opts.logger } : {}),
        ...(opts.loginTimeoutMs !== undefined ? { timeoutMs: opts.loginTimeoutMs } : {}),
      });
      if (mine !== generation) {
        login.cancel();
        throw new PreconditionError(
          "This login was superseded by a newer gsc_auth_login or a logout.",
          {
            remedy: "Use the newer login's authorize URL (gsc_auth_status shows it).",
          },
        );
      }
      pending = login;
      // Only the CURRENT login may report back: a superseded one rejects
      // with "cancelled", and that must not show up beside a fresh success.
      void login.done.then(
        () => {
          if (pending !== login) return;
          pending = undefined;
          lastError = undefined;
          opts.client.resetIdentity();
        },
        (err: unknown) => {
          if (pending !== login) return;
          pending = undefined;
          lastError = err instanceof Error ? err.message : String(err);
        },
      );

      opts.logger?.warn?.(
        `Open this URL to sign in to Google Search Console:\n${login.authorizeUrl}`,
      );
      const browser: OpenResult = open
        ? await opts.openBrowser(login.authorizeUrl)
        : { opened: false, reason: "open was false" };

      if (browser.opened && waitMs > 0) {
        const winner = await Promise.race([
          login.done.then((tokens) => ({ tokens })),
          new Promise<undefined>((resolve) => {
            setTimeout(() => resolve(undefined), waitMs).unref?.();
          }),
        ]);
        if (winner) return { signedIn: true, tokens: winner.tokens };
      }
      return { signedIn: false, pending: true, authorizeUrl: login.authorizeUrl, browser };
    },

    async logout() {
      generation += 1;
      const cancelling = pending;
      pending = undefined;
      lastError = undefined;
      cancelling?.cancel();
      const tokens = opts.store.read();
      // Revoke at Google too, not just locally: a deleted file leaves a live
      // refresh token in any backup or copy of it.
      const revoked = tokens && opts.oauth ? await opts.oauth.revoke(tokens.refreshToken) : false;
      opts.store.clear();
      opts.client.resetIdentity();
      return { hadLogin: tokens !== undefined, revoked };
    },
  };
};
