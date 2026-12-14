// SPDX-License-Identifier: LGPL-3.0-only

/**
 * globnotes server entry point (Deno/TypeScript).
 *
 * @pathfinder/pathfinder owns routing: filesystem-routed endpoints
 * (server/api/endpoints/), an app-wide auth middleware (_/00-auth.ts),
 * a root crossing-rest catch-all for vault files and note pages, and a
 * package-owned /_status ops face. A thin wrapper first applies host
 * admission (GLOBNOTES__SERVER_ALLOWEDHOSTS, server/host_admission.ts) to every
 * request, then re-homes the configured path prefix onto each Request
 * before the app sees it.
 */

import { pathfinder } from "@pathfinder/pathfinder";
import { openInstanceIdentity } from "./auth/instance.ts";
import { prepareVaultServices } from "./vaults/services.ts";
import { GlobalConfig } from "./config.ts";
import { rewriteIndexHtml } from "./helpers.ts";
import { admitHost, createRebindingWarner } from "./host_admission.ts";
import { withRequestBodyLifetime } from "./http_request.ts";
import { handoffHttpResponse } from "./auth/http_policy.ts";
import { initializeLogger, logger } from "./logger.ts";
import { config, configuration } from "./config/loader.ts";
import {
  singleVaultBindings,
  singleVaultSettings,
} from "./config/single_vault.ts";
import { snapshotEnvironment } from "./environment.ts";
import { createMcpEndpoint, identityMcpCaller } from "./mcp/endpoint.ts";
import { createMcpVault } from "./mcp/vault.ts";
import { createRateLimiter } from "./mcp/rate_limit.ts";
import { initState, state } from "./state.ts";
import { type AppVersion, readAppVersion } from "./version.ts";
import { formatVersion } from "../shared/version.ts";

// Release identity first: a missing or invalid VERSION/GLOBNOTES_REVISION
// stops startup before anything else is touched.
const environment = snapshotEnvironment();
let appVersion: AppVersion, globalConfig: GlobalConfig;
let prepared: ReturnType<typeof prepareVaultServices>;
try {
  appVersion = readAppVersion({ env: { get: (key) => environment[key] } });
  config({ env: environment, vaults: singleVaultBindings });
  globalConfig = new GlobalConfig(
    singleVaultSettings(configuration(), environment),
  );
  prepared = prepareVaultServices(globalConfig);
} catch (error) {
  console.error((error as Error).message);
  Deno.exit(1);
}
initializeLogger(globalConfig.resolved.instance.log.level);
logger.info(`globnotes ${formatVersion(appVersion)}`);
let identity: Awaited<ReturnType<typeof openInstanceIdentity>>;
let vault!: Awaited<ReturnType<typeof prepared.open>>;
try {
  globalConfig.resolved.vault.prepareParents();
  identity = await openInstanceIdentity(
    globalConfig,
    () => prepared.plugins,
    appVersion,
    { onSetupCommitted: () => vault.reconcileOwners() },
  );
  try {
    vault = await prepared.open(identity.composition, { retire() {} });
    initState(
      globalConfig,
      identity,
      vault.notes,
      vault.indexer,
      vault.files,
      vault.plugins,
      vault.hub,
    );
    state.version = appVersion;
    state.operations = vault.operations;
    state.actions = vault.actions;
    state.pluginData = vault.pluginData;
    state.pluginEndpoints = vault.pluginEndpoints;
    state.pluginNetwork = vault.pluginNetwork;
    state.metadata = vault.metadata;
    state.drivers = vault.drivers;
    // The MCP endpoint uses the same authentication and write path as REST.
    // Disabled, /_/mcp answers 404.
    state.mcp = globalConfig.mcpEnabled
      ? createMcpEndpoint({
        vault: createMcpVault(vault),
        writable: () => vault.lifecycle.writable(),
        version: () => formatVersion(appVersion) || "dev",
        callerAccess: identityMcpCaller(identity.composition.auth),
        rateLimiter: createRateLimiter({
          perMinute: globalConfig.mcpRateLimit,
        }),
      })
      : null;
    vault.activate();
  } catch (error) {
    await vault?.close().catch((cleanup) => logger.error(String(cleanup)));
    await identity.close().catch((cleanup) => logger.error(String(cleanup)));
    throw error;
  }
} catch (error) {
  console.error((error as Error).message);
  Deno.exit(1);
}
// Publish the path prefix into the built client before serving it
// (Python: rewrite_index_html at import). Only when the client build
// exists — dev checkouts run the server alone.
try {
  rewriteIndexHtml(
    "client/dist/index.html",
    globalConfig.pathPrefix,
    globalConfig.brandName,
  );
} catch {
  logger.debug("client/dist/index.html not present; skipping rewrite.");
}

if (identity.bootstrap.status().setupRequired) {
  logger.info("First-run setup required. Open the web UI to complete setup.");
}
// DNS-rebinding exposure (server/host_admission.ts): checked now and after
// every access-policy change, including setup and Everybody else changes.
const rebindingWarner = createRebindingWarner((message) =>
  logger.warning(message)
);
const updateExposure = () =>
  rebindingWarner.update({
    setupRequired: identity.bootstrap.status().setupRequired,
    everybody: identity.acl.capture().value.everybody,
    allowedHosts: globalConfig.allowedHosts,
  });
updateExposure();
const unbindExposure = identity.composition.subscribe(updateExposure);
const hostname = globalConfig.resolved.instance.server.host;
const port = globalConfig.resolved.instance.server.port;
const prefix = globalConfig.pathPrefix;

const app = await pathfinder({
  roots: [new URL("./api/endpoints/", import.meta.url)],
});

const allowedHosts = globalConfig.allowedHosts;
const handle = withRequestBodyLifetime((req, info: Deno.ServeHandlerInfo) => {
  // Host admission first: one check for every route (server/host_admission.ts).
  const misdirected = admitHost(allowedHosts, req);
  if (misdirected) return misdirected;
  if (!prefix) return app(req, info);
  const url = new URL(req.url);
  // Exact segment matching: /notes-other is NOT the /notes app.
  if (url.pathname !== prefix && !url.pathname.startsWith(prefix + "/")) {
    return Response.json({ detail: "Not Found" }, { status: 404 });
  }
  const stripped = url.pathname.slice(prefix.length) || "/";
  const target = new URL(stripped, url.origin);
  // The prefix wrapper must preserve the query — plugin APIs depend on it.
  target.search = url.search;
  return app(new Request(target, req), info);
});
const httpServer = Deno.serve(
  { hostname, port },
  async (request, info) => handoffHttpResponse(await handle(request, info)),
);
// Retire driver admission before closing either key custody or hub metadata.
let shuttingDown = false;
const shutdown = async () => {
  if (shuttingDown) return;
  shuttingDown = true;
  try {
    await vault.close();
  } finally {
    unbindExposure();
    await identity.close();
  }
  // Persistent browser streams do not have a natural completion. Process exit
  // closes them after the owned driver/storage teardown, as SIGTERM did before.
  Deno.exit();
};
Deno.addSignalListener("SIGTERM", () => {
  shutdown().catch(() => Deno.exit(1));
});
Deno.addSignalListener("SIGINT", () => {
  shutdown().catch(() => Deno.exit(1));
});
// The bound port: equal to server.port, or the OS-assigned one when that
// is 0 (test launchers read it from this line).
const boundPort = (httpServer.addr as Deno.NetAddr).port;
logger.info(
  `globnotes listening on http://${hostname}:${boundPort}${globalConfig.pathPrefix}`,
);
