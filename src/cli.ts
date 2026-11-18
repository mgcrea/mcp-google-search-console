#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { ZodError } from "zod";

import { BUILD_INFO } from "#/build-info";
import { isConfigured, loadConfigSafely, setupInstructions } from "#/config";
import { createServer } from "#/server";

// Everything goes to stderr: stdout is the MCP protocol channel, and a stray
// log line there corrupts the stream.
const stderrLogger = {
  debug: (...args: unknown[]) => {
    if (process.env.GSC_DEBUG) console.error("[google-search-console-mcp]", ...args);
  },
  warn: (...args: unknown[]) => console.error("[google-search-console-mcp]", ...args),
  error: (...args: unknown[]) => console.error("[google-search-console-mcp]", ...args),
};

/** Show a config mistake as its field messages, not 40 frames of zod internals. */
const describeFatal = (err: unknown): string => {
  if (err instanceof ZodError) {
    return err.issues
      .map((issue) => {
        const path = issue.path.join(".");
        return path ? `${path}: ${issue.message}` : issue.message;
      })
      .join("\n");
  }
  return err instanceof Error ? err.message : String(err);
};

const main = async (): Promise<void> => {
  stderrLogger.warn(
    `${BUILD_INFO.name}@${BUILD_INFO.version} (git ${BUILD_INFO.gitCommit} ${BUILD_INFO.gitCommitDate}, node ${process.version})`,
  );
  const config = loadConfigSafely();
  const { server, client, auth } = createServer({ config, logger: stderrLogger });
  const transport = new StdioServerTransport();
  await server.connect(transport);
  const status = auth.tokenProvider.describe();
  stderrLogger.warn(
    `google-search-console-mcp connected (oauth-client=${isConfigured(config) ? "set" : "MISSING"}, ` +
      `signed-in=${status.signedIn ? "yes" : "no"}, ` +
      `token=${config.refreshToken ? "env" : config.tokenFile}, ` +
      `writes=${config.allowWrites ? "ENABLED" : "disabled"})`,
  );
  for (const issue of config.issues) stderrLogger.warn(`config: ${issue}`);
  for (const line of setupInstructions(config)) stderrLogger.warn(line);

  // The account picks which properties are readable, so say which one — after
  // connect, and not awaited: startup must never depend on the network.
  if (status.signedIn) {
    client
      .listSites()
      .then((sites) =>
        stderrLogger.warn(
          `acting as ${client.account() ?? "an unknown Google account (no email scope)"}, ` +
            `${sites.length} accessible ${sites.length === 1 ? "property" : "properties"}`,
        ),
      )
      .catch((err: unknown) =>
        stderrLogger.warn(
          `could not list properties: ${err instanceof Error ? err.message : String(err)}`,
        ),
      );
  }

  const shutdown = (signal: string): void => {
    stderrLogger.warn(`received ${signal}, shutting down`);
    process.exit(0);
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
};

main().catch((err: unknown) => {
  console.error(`[google-search-console-mcp] fatal: ${describeFatal(err)}`);
  process.exit(1);
});
