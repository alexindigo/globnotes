// SPDX-License-Identifier: LGPL-3.0-only
import { pathfinder } from "@pathfinder/pathfinder";
import { assert } from "@std/assert";
import { IdentityBootstrap } from "../../server/auth/bootstrap.ts";
import { OwnAccount } from "../../server/auth/account.ts";
import { InstanceAuthority } from "../../server/auth/authority.ts";
import {
  createVaultMcpEndpoint,
  createVaultRoutes,
  stripRequestPrefix,
  withVaultAssetHead,
} from "../../server/vaults/routes.ts";
import { createRateLimiter } from "../../server/mcp/rate_limit.ts";
import { admitHost, parseAllowedHosts } from "../../server/host_admission.ts";
import { handoffHttpResponse } from "../../server/auth/http_policy.ts";
import { createUuid } from "../../shared/uuid.ts";
import { identityTokenScope } from "../../shared/identity_token.ts";
import type { FixtureScope } from "./fixture_scope.ts";
import { ACCOUNT_A, identityFixture, VAULT_A, VAULT_B } from "./identity.ts";
import { vaultServicesFixture } from "./vault_services.ts";
import { signIn } from "./session_delivery.ts";

export const unavailableId = "00000000-0000-4000-8000-000000000060";
const prefix = "/house/notes";
export type VaultRouting = Awaited<ReturnType<typeof prepareRouting>>;
/** `environment` prepares what more the configuration names, such as a source. */
export function vaultRoutingFixture<R>(
  run: (fixture: VaultRouting) => Promise<R>,
  environment: (
    scope: FixtureScope,
  ) => Promise<Record<string, string>> = () => Promise.resolve({}),
) {
  return identityFixture(async (root, scope) => {
    await run(await prepareRouting(root, scope, await environment(scope)));
  });
}

async function prepareRouting(
  root: string,
  scope: FixtureScope,
  environment: Record<string, string>,
) {
  const metadata = `${root}/state`;
  for (const name of ["alpha", "beta"]) {
    Deno.mkdirSync(`${root}/${name}`);
    Deno.writeTextFileSync(`${root}/${name}/same.md`, `${name} text`);
    Deno.writeTextFileSync(
      `${root}/${name}/attachment.txt`,
      `${name} attachment`,
    );
  }
  Deno.mkdirSync(`${metadata}/workshop`, { recursive: true });
  const unavailableAcl = `${metadata}/workshop/access.json`;
  Deno.writeTextFileSync(
    unavailableAcl,
    JSON.stringify({
      version: 1,
      vaultId: unavailableId,
      revision: 1,
      updateId: null,
      updateActorId: null,
      everybody: "none",
      grants: { [ACCOUNT_A]: "view" },
    }),
  );
  const fixture = vaultServicesFixture(
    root,
    scope,
    undefined,
    {
      GLOBNOTES__SERVER_PATHPREFIX: prefix,
      GLOBNOTES__METADATA_PATH: metadata,
      GLOBNOTES_WORKSHOP_PATH: `${root}/unmounted_workshop`,
      GLOBNOTES__HUB_SCANINTERVAL: "600",
      ...environment,
    },
    { routableAccounts: true },
  );
  const { registry, services, sessions, lifetime } = fixture;
  const release = { version: "3.0.1", revision: null };
  const bootstrap = new IdentityBootstrap(sessions.accounts, sessions, {
    lease: lifetime,
    legacy: () => false,
  });
  scope.defer(() => bootstrap.dispose());
  const routes = createVaultRoutes({
    registry,
    services,
    prefix,
    release,
    instance: {
      sessions,
      lifetime,
      bootstrap,
      account: new OwnAccount(
        new InstanceAuthority(sessions, () => null, lifetime),
      ),
    },
    shell: () =>
      new Response("neutral app shell", {
        headers: { "Content-Type": "text/html" },
      }),
  });
  for (const [name, id] of [["alpha", VAULT_A], ["beta", VAULT_B]]) {
    registry.register(
      { name, id, origin: "created" },
      createUuid(),
      registry.snapshot().revision,
    );
  }
  for (
    const [id, everybody] of [[VAULT_A, "edit"], [VAULT_B, "none"]] as const
  ) {
    const bundle = await services.open(id);
    assert(bundle);
    const acl = bundle.identity.vault.acl;
    acl.save({ everybody, grants: { [ACCOUNT_A]: "admin" } }, undefined, {
      updateId: createUuid(),
      actorId: null,
    });
    assert(await services.activate(id));
    await bundle.indexer.settle();
    const dir = `${bundle.config.statePath}/brand`;
    Deno.mkdirSync(dir);
    Deno.writeTextFileSync(`${dir}/logo.svg`, `logo for ${id}`);
  }
  const vaultMcp = createVaultMcpEndpoint(routes, {
    version: () => "3.0.1",
    rateLimiter: createRateLimiter({ perMinute: 3 }),
  });
  scope.defer(vaultMcp.close);
  const app = await pathfinder({
    roots: [new URL("../../server/api/endpoints/", import.meta.url)],
    app: { vaultRoutes: routes, vaultMcp },
  });
  const handle = withVaultAssetHead(routes, (request) => app(request));
  const host = "globnotes.test";
  const allow = parseAllowedHosts(host)!;
  async function fetchRequest(request: Request) {
    const rejected = admitHost(allow, request);
    if (rejected) return rejected;
    const local = stripRequestPrefix(request, prefix);
    return local
      ? handoffHttpResponse(await handle(local, undefined))
      : Response.json({ detail: "Not Found" }, { status: 404 });
  }
  const { access_token } = await signIn(sessions, {
    username: "alice",
    password: "route-password",
  });
  const { access_token: restrictedToken } = await signIn(sessions, {
    username: "recipient",
    password: "temporary-password",
  });
  const { access_token: nonmemberToken } = await signIn(sessions, {
    username: "bob",
    password: "other-password",
  });
  const cookie = `${identityTokenScope(prefix).cookieName}=${
    encodeURIComponent(access_token)
  }`;
  const request = (path: string, init?: RequestInit) =>
    new Request(`http://${host}${prefix}${path}`, init);
  return {
    ...fixture,
    scope,
    /** The Admin of both vaults, and their IDs by name. */
    adminId: ACCOUNT_A,
    vaultIds: { alpha: VAULT_A, beta: VAULT_B },
    routes,
    fetchRequest,
    request,
    cookie,
    prefix,
    root,
    metadata,
    unavailableAcl,
    auth: { authorization: `Bearer ${access_token}` },
    restricted: { authorization: `Bearer ${restrictedToken}` },
    nonmember: { authorization: `Bearer ${nonmemberToken}` },
    fetch: (path: string, init?: RequestInit) =>
      fetchRequest(request(path, init)),
  };
}
