// SPDX-License-Identifier: LGPL-3.0-only
import { AccountRepository } from "../../server/auth/accounts.ts";
import {
  InstanceSessions,
  SessionRepository,
} from "../../server/auth/sessions.ts";
import { loadInstanceConfig } from "../../server/config/loader.ts";
import { instanceMetadataPath } from "../../server/config/paths.ts";
import { createOperationLease } from "../../server/operation_lease.ts";
import { openVaultRegistry } from "../../server/vaults/registry.ts";
import { createVaultServiceRegistry } from "../../server/vaults/services.ts";
import {
  importFixtureAccount,
  recoveryForRoot,
} from "./account_preparation.ts";
import type { FixtureScope } from "./fixture_scope.ts";
import { ACCOUNT_A, identityAccount } from "./identity.ts";
import { fixturePasswordHash } from "./fixture_password.ts";

export function vaultServicesFixture(
  root: string,
  scope: FixtureScope,
  index?: Parameters<typeof createVaultServiceRegistry>[1]["index"],
  overrides: Record<string, string> = {},
  options?: {
    routableAccounts?: true;
    reopen?: true;
    scheduler?: Parameters<typeof createVaultServiceRegistry>[1]["scheduler"];
    updateClock?: Parameters<
      typeof createVaultServiceRegistry
    >[1]["updateClock"];
    bundledRoot?: string;
    hash?: NonNullable<
      ConstructorParameters<typeof AccountRepository>[2]
    >["hash"];
    transactionCheckpoint?: Parameters<
      typeof openVaultRegistry
    >[0]["transactionCheckpoint"];
  },
) {
  const env = {
    GLOBNOTES__VAULTS_BASEPATH: root,
    GLOBNOTES__INDEX_BATCHSIZE: "1",
    GLOBNOTES__INDEX_BATCHDELAY: "0.001",
    GLOBNOTES__PLUGINS_RENDERWORKERS: "1",
    ...overrides,
  };
  const config = loadInstanceConfig({ env, overlayPath: null }).config;
  const instancePath = instanceMetadataPath(root, config.metadata.path);
  const accounts = new AccountRepository(instancePath, undefined, {
    hash: options?.hash,
  });
  scope.defer(() => accounts.retireCredentials());
  if (options?.reopen) {
    // Reopen the exact persisted account/signing state from an earlier owner.
  } else if (options?.routableAccounts) {
    importFixtureAccount(
      accounts,
      identityAccount({
        id: ACCOUNT_A,
        passwordHash: fixturePasswordHash("route-password"),
      }),
    );
    importFixtureAccount(
      accounts,
      identityAccount({
        id: "00000000-0000-4000-8000-000000000073",
        login: "recipient",
        passwordHash: fixturePasswordHash("temporary-password"),
        passwordChangeRequired: true,
      }),
    );
    importFixtureAccount(
      accounts,
      identityAccount({
        id: "00000000-0000-4000-8000-000000000074",
        login: "bob",
        passwordHash: fixturePasswordHash("other-password"),
      }),
    );
  } else importFixtureAccount(accounts, identityAccount());
  const signing = new SessionRepository(instancePath);
  if (!options?.reopen) signing.initialize();
  const sessions = new InstanceSessions(accounts, signing, {
    expirySeconds: 1000,
  });
  const lock = recoveryForRoot(instancePath);
  scope.defer(lock.close);
  const life = createOperationLease("live", [() => undefined]);
  scope.defer(life.retire);
  const registry = openVaultRegistry({
    config,
    accounts,
    authority: lock.authority,
    transactionCheckpoint: options?.transactionCheckpoint,
    retainIdentityRecovery: () => {
      throw new Error("Unexpected identity recovery");
    },
  });
  scope.defer(registry.close);
  const services = createVaultServiceRegistry(registry, {
    config,
    instancePath,
    env,
    sessions,
    lifetime: life.lease,
    release: { version: null, revision: null },
    setupStatus: () => ({ setupRequired: false }),
    pathPrefix: (name) => `/${name}`,
    index,
    scheduler: options?.scheduler,
    updateClock: options?.updateClock,
    bundledRoot: options?.bundledRoot,
  });
  scope.defer(services.close);
  return {
    registry,
    services,
    instancePath,
    config,
    env,
    sessions,
    signing,
    lifetime: life.lease,
  };
}
