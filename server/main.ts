// SPDX-License-Identifier: LGPL-3.0-only

import { pathfinder } from "@pathfinder/pathfinder";
import { createOwnershipScope } from "../shared/ownership.js";
import { formatVersion } from "../shared/version.ts";
import { vaultLayout, vaultUrls } from "../shared/vault_urls.ts";
import { OwnAccount } from "./auth/account.ts";
import type { EverybodyLevel } from "./auth/acl.ts";
import { InstanceAuthority } from "./auth/authority.ts";
import { IdentityBootstrap } from "./auth/bootstrap.ts";
import { handoffHttpResponse } from "./auth/http_policy.ts";
import { openRegistryIdentity } from "./auth/instance.ts";
import { serveIndex } from "./catchall.ts";
import { allowedSourcesWithoutAddress } from "./config/consumers.ts";
import { config } from "./config/loader.ts";
import { snapshotEnvironment } from "./environment.ts";
import { renderIndexHtml } from "./helpers.ts";
import {
  admitHost,
  createRebindingWarner,
  parseAllowedHosts,
} from "./host_admission.ts";
import { withRequestBodyLifetime } from "./http_request.ts";
import { initializeLogger, logger } from "./logger.ts";
import { createRateLimiter } from "./mcp/rate_limit.ts";
import { openVaultCreation } from "./vaults/creation.ts";
import {
  createVaultMcpEndpoint,
  createVaultRoutes,
  stripRequestPrefix,
  withVaultAssetHead,
} from "./vaults/routes.ts";
import { createVaultServiceRegistry } from "./vaults/services.ts";
import { readAppVersion } from "./version.ts";

async function start() {
  // Release errors stop startup before persistent state is touched.
  const environment = snapshotEnvironment();
  const release = readAppVersion({ env: { get: (key) => environment[key] } });
  const instance = config({ env: environment });
  const { host: hostname, port, pathprefix: prefix } = instance.server;
  const allowedHosts = parseAllowedHosts(
    instance.server.allowedhosts.join(","),
  );
  initializeLogger(instance.log.level);
  logger.info(`globnotes ${formatVersion(release)}`);
  for (const id of allowedSourcesWithoutAddress(instance.plugins)) {
    logger.warning(
      `Plugin source '${id}' is allowed but has no address. Set plugins.sources.${id}.url.`,
    );
  }
  const custody = createOwnershipScope();
  try {
    const { value: identity } = await custody.acquire(
      () => openRegistryIdentity(instance),
      (owner) => owner.close(),
    );
    const { registry, sessions, lifetime } = identity;
    const warner = createRebindingWarner((message) => logger.warning(message));
    let observeExposure = false;
    const updateExposure = () => {
      let everybody: EverybodyLevel = "none";
      for (const { record } of registry.snapshot().active) {
        const level = services.activeBundle(record.id)?.identity.vault.acl
          .capture().value.everybody;
        if (level === "edit") {
          everybody = level;
          break;
        }
        if (level === "view") everybody = level;
      }
      warner.update({
        everybody,
        allowedHosts,
        setupRequired: setupStatus().setupRequired,
      });
    };
    let bootstrap: IdentityBootstrap | undefined = undefined;
    const setupStatus = () => bootstrap!.status();
    custody.defer(() => bootstrap?.dispose());
    const services = createVaultServiceRegistry(registry, {
      config: instance,
      instancePath: registry.instancePath,
      env: environment,
      sessions,
      lifetime,
      release,
      setupStatus,
      onAccessChanged: () => {
        if (observeExposure) updateExposure();
      },
      pathPrefix(name) {
        const { active, revision } = registry.snapshot();
        const layout = vaultLayout(
          active.map(({ record }) => record),
          revision,
        );
        return vaultUrls(prefix, layout, name).note().slice(0, -1);
      },
    });
    custody.defer(() => services.close());
    const creation = openVaultCreation({
      registry,
      runtime: services,
      sessions,
      env: environment,
      metadataBase: instance.metadata.path,
      prefix,
    });
    custody.defer(() => creation.close());
    bootstrap = new IdentityBootstrap(identity.accounts, sessions, {
      lease: lifetime,
      legacy: identity.legacy,
      target: registry.setupTarget(),
      transaction: registry.identityTransaction(),
      first: instance.accounts.first,
      async onSetupCommitted() {
        updateExposure();
        await Promise.all(
          registry.snapshot().active.map(({ record }) =>
            services.activeBundle(record.id)?.reconcileOwners()
          ),
        );
      },
    });
    await bootstrap.provisionConfigured();
    if (bootstrap.status().setupRequired) {
      logger.info(
        "First-run setup required. Open the web UI to complete setup.",
      );
    }
    const account = new OwnAccount(
      new InstanceAuthority(
        sessions,
        () => null,
        lifetime,
      ),
    );
    for (const { record, available } of registry.snapshot().active) {
      if (!available) continue;
      try {
        if (await services.open(record.id)) await services.activate(record.id);
      } catch (error) {
        logger.error("Vault service startup failed:", error);
      }
    }
    observeExposure = true;
    updateExposure();
    let shellHtml: string | null = null;
    try {
      const raw = Deno.readTextFileSync("client/dist/index.html");
      shellHtml = renderIndexHtml(raw, prefix, null);
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
      logger.debug(
        "client/dist/index.html not present; skipping shell rendering.",
      );
    }
    const routes = createVaultRoutes({
      registry,
      services,
      creation,
      prefix,
      release,
      instance: { sessions, lifetime, bootstrap, account },
      provisioning: registry.provisioning,
      shell: shellHtml !== null
        ? () =>
          new Response(shellHtml, {
            headers: { "content-type": "text/html; charset=utf-8" },
          })
        : serveIndex,
    });
    const mcp = instance.mcp.enabled
      ? createVaultMcpEndpoint(routes, {
        version: () => formatVersion(release) || "dev",
        rateLimiter: createRateLimiter({ perMinute: instance.mcp.ratelimit }),
      })
      : null;
    if (mcp) custody.defer(mcp.close);
    const app = await pathfinder({
      roots: [new URL("./api/endpoints/", import.meta.url)],
      app: Object.freeze({ vaultRoutes: routes, vaultMcp: mcp }),
    });
    const serve = withVaultAssetHead(routes, app);
    let shuttingDown = false;
    const handle = withRequestBodyLifetime(
      (request, info: Deno.ServeHandlerInfo) => {
        if (shuttingDown) return new Response(null, { status: 503 });
        const rejected = admitHost(allowedHosts, request);
        if (rejected) return rejected;
        const local = stripRequestPrefix(request, prefix);
        return local
          ? serve(local, info)
          : Response.json({ detail: "Not Found" }, {
            status: 404,
          });
      },
    );
    const httpServer = Deno.serve(
      { hostname, port },
      async (request, info) => handoffHttpResponse(await handle(request, info)),
    );
    const shutdown = () => {
      if (shuttingDown) return;
      shuttingDown = true;
      void custody.releaseAll().then((report) => {
        report.throwIfFailed();
        // Persistent browser response streams end with the process, after
        // owned driver, plugin and storage teardown.
        Deno.exit();
      }).catch((error) => {
        logger.error("Instance shutdown failed:", error);
        Deno.exit(1);
      });
    };
    Deno.addSignalListener("SIGTERM", shutdown);
    Deno.addSignalListener("SIGINT", shutdown);
    const boundPort = (httpServer.addr as Deno.NetAddr).port;
    logger.info(
      `globnotes listening on http://${hostname}:${boundPort}${prefix}`,
    );
  } catch (error) {
    (await custody.releaseAll()).throwIfFailed(error);
    throw error;
  }
}

try {
  await start();
} catch (error) {
  console.error((error as Error).message);
  Deno.exit(1);
}
