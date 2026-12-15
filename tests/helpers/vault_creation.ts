// SPDX-License-Identifier: LGPL-3.0-only
import { assert } from "@std/assert";
import { IdentityBootstrap } from "../../server/auth/bootstrap.ts";
import { OwnAccount } from "../../server/auth/account.ts";
import { InstanceAuthority } from "../../server/auth/authority.ts";
import { openVaultCreation } from "../../server/vaults/creation.ts";
import { createVaultRoutes } from "../../server/vaults/routes.ts";
import { signIn } from "./session_delivery.ts";
import { vaultServicesFixture } from "./vault_services.ts";
import type { FixtureScope } from "./fixture_scope.ts";

export async function prepareCreation(
  root: string,
  scope: FixtureScope,
  options: {
    reopen?: true;
    relocated?: true;
    env?: Record<string, string>;
    index?: Parameters<typeof vaultServicesFixture>[2];
    hash?: NonNullable<Parameters<typeof vaultServicesFixture>[5]>["hash"];
    now?: () => number;
    checkpoint?: Parameters<typeof openVaultCreation>[0]["checkpoint"];
    transactionCheckpoint?: NonNullable<
      Parameters<typeof vaultServicesFixture>[5]
    >["transactionCheckpoint"];
  } = {},
) {
  const { registry, services, sessions, lifetime, config, env, instancePath } =
    vaultServicesFixture(
      root,
      scope,
      options.index,
      {
        GLOBNOTES__HUB_SCANINTERVAL: "600",
        ...(options.relocated
          ? { GLOBNOTES__METADATA_PATH: `${root}/state` }
          : {}),
        ...options.env,
      },
      undefined,
      {
        routableAccounts: true,
        reopen: options.reopen,
        hash: options.hash,
        transactionCheckpoint: options.transactionCheckpoint,
      },
    );
  const prefix = "/house";
  const release = { version: null, revision: null };
  const bootstrap = new IdentityBootstrap(sessions.accounts, sessions, {
    lease: lifetime,
    legacy: () => false,
  });
  scope.defer(() => bootstrap.dispose());
  const account = new OwnAccount(
    new InstanceAuthority(sessions, () => null, lifetime),
  );
  const creation = openVaultCreation({
    registry,
    runtime: services,
    sessions,
    env,
    metadataBase: config.metadata.path,
    prefix,
    now: options.now,
    checkpoint: options.checkpoint,
  });
  const routes = createVaultRoutes({
    registry,
    services,
    prefix,
    release,
    instance: { sessions, lifetime, account, bootstrap },
    shell: () => new Response("shell"),
    provisioning: registry.provisioning,
    creation,
  });
  const credentials = async (login: string, password: string) => {
    const { access_token } = await signIn(sessions, {
      username: login,
      password,
    });
    return { authorization: `Bearer ${access_token}` };
  };
  const headers = await credentials("alice", "route-password");
  const request = (path: string, init?: RequestInit) =>
    new Request(`http://globnotes.test${path}`, init);
  const post = (input: unknown, auth: HeadersInit | null = headers) =>
    routes.create(request("/_/api/vaults", {
      method: "POST",
      headers: auth ?? {},
      body: JSON.stringify(input),
    }));
  async function openRegistered() {
    for (const { record, available } of registry.snapshot().active) {
      if (!available) continue;
      assert(await services.open(record.id));
      assert(await services.activate(record.id));
    }
  }
  return {
    registry,
    services,
    sessions,
    routes,
    post,
    request,
    headers,
    credentials,
    instancePath,
    openRegistered,
  };
}
