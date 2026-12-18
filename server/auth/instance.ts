// SPDX-License-Identifier: LGPL-3.0-only
import { createOwnershipScope } from "../../shared/ownership.js";
import type { GlobalConfig } from "../config.ts";
import { BoundFileStore } from "../config/file_store.ts";
import { physicalStateRoot } from "../config/state_root.ts";
import { captureSingleVaultBinding } from "../config/vault_binding.ts";
import { serviceSettings } from "../config/consumers.ts";
import {
  createOperationLease,
  type OperationLease,
} from "../operation_lease.ts";
import type { PluginManager } from "../plugins/manager.ts";
import type { CredentialOptions } from "./account_credentials.ts";
import { AccountRepository } from "./accounts.ts";
import { AclRepository } from "./acl.ts";
import { OwnAccount } from "./account.ts";
import { VaultAccess } from "./access.ts";
import { AccountProvisioning } from "./provisioning.ts";
import { InstanceSessions, SessionRepository } from "./sessions.ts";
import {
  IdentityBootstrap,
  IdentityMigrationRequired,
  IdentityRecoveryError,
  legacyIdentityCheck,
  openIdentityTransaction,
} from "./bootstrap.ts";
import { type IdentityCheckpoint, IdentityTransaction } from "./transaction.ts";
import {
  acquireOfflineRecovery,
  assertOfflineRecovery,
} from "./offline_recovery.ts";
import { createIdentityComposition } from "./composition.ts";
import { singleVaultPaths } from "../config/single_vault.ts";
import type { InstanceConfig } from "../config/schema.ts";
import { openVaultRegistry } from "../vaults/registry.ts";

// Some failed releases leave evidence only in the original transaction (for
// example, an unlinked journal or an unjournaled discard). Keep its exclusive
// lock and recovery lease until a later startup joins and finishes it.
const pendingRecovery = new Map<string, {
  readonly vaultRoot: string;
  resume(): Promise<void>;
}>();

/** Open under exclusive custody before publishing the active identity owners.
 * The returned lease owns these exact repositories and exclusive root until close.
 * Recovery authority never escapes into HTTP or the returned services. */
export async function openInstanceIdentity(
  config: GlobalConfig,
  plugins: () => PluginManager,
  release: { version: string | null; revision: string | null },
  options: {
    signal?: AbortSignal;
    credentials?: CredentialOptions;
    seedCheckpoint?: Parameters<IdentityBootstrap["provisionConfigured"]>[0];
    recoveryCheckpoint?: (phase: string) => void;
    sessionClock?: ConstructorParameters<typeof InstanceSessions>[3];
    onSetupCommitted?: () => Promise<void>;
    transactionCheckpoint?: (phase: IdentityCheckpoint) => void;
  } = {},
) {
  // Capture resolved paths before lock acquisition yields. A caller cannot
  // retarget the startup by mutating its settings projection during hashing.
  const settings = Object.freeze({ ...config.resolved });
  const legacy = legacyIdentityCheck(settings, settings.instance.metadata.path);
  const { signal, credentials } = options;
  const version = Object.freeze({ ...release });
  const custody = createOwnershipScope();
  let lifetime: ReturnType<typeof createOperationLease<"live">> | undefined;
  let accounts: AccountRepository | undefined;
  let assertActive: ((operationId?: string) => void) | undefined;
  let closing: Promise<void> | undefined;
  const retire = () => {
    lifetime?.retire();
    accounts?.retireCredentials();
  };
  const close = () => {
    retire();
    return closing ??= custody.releaseAll().then((report) =>
      report.throwIfFailed()
    );
  };
  try {
    signal?.throwIfAborted();
    const root = physicalStateRoot(settings.instancePath);
    const pending = pendingRecovery.get(root);
    if (pending) {
      if (pending.vaultRoot !== settings.statePath) {
        throw new IdentityRecoveryError();
      }
      await pending.resume();
      signal?.throwIfAborted();
    }
    // Request teardown always drains its own scope. The lock can outlive it
    // only by transferring to the recovery record for this physical root.
    const rootCustody = createOwnershipScope();
    custody.defer(async () => (await rootCustody.releaseAll()).throwIfFailed());
    const lock = await rootCustody.acquire(
      () => acquireOfflineRecovery(settings.instancePath),
      (owner) => owner.close(),
    );
    const { authority } = lock.value;
    const offline = assertOfflineRecovery(authority, settings.instancePath);
    const retain = (
      transaction: IdentityTransaction,
      retireRecovery: () => void,
      shutdownLease?: OperationLease<"recovery">,
    ) => {
      const recoveryCustody = createOwnershipScope();
      // Retire recovery authority before releasing the acquired lock (LIFO).
      rootCustody.transfer(lock, recoveryCustody);
      recoveryCustody.defer(retireRecovery);
      let completion: Promise<void> | undefined;
      pendingRecovery.set(root, {
        vaultRoot: settings.statePath,
        resume() {
          if (!completion) {
            if (shutdownLease) {
              transaction.recoverAfterShutdown(authority, shutdownLease);
            } else transaction.recover(authority);
            transaction.close();
            completion = recoveryCustody.releaseAll().then((report) =>
              report.throwIfFailed()
            ).finally(() => pendingRecovery.delete(root));
          }
          return completion;
        },
      });
    };
    lifetime = createOperationLease("live", [(operationId) => {
      signal?.throwIfAborted();
      custody.assertCurrent();
      assertActive?.(operationId);
      return undefined;
    }], [offline]);
    const lease = lifetime.lease;
    accounts = new AccountRepository(
      settings.instancePath,
      undefined,
      credentials,
    );
    custody.defer(() => accounts!.retireCredentials());
    // A present binding constrains replay before either participant is touched.
    // If absent, recover first, then let I14a adopt the settled ACL's exact ID.
    const bindingBefore = captureSingleVaultBinding(
      settings.instancePath,
      lease.assertCurrent,
    );
    const accessFilename = `${settings.statePath}/access.json`;
    if (bindingBefore.value) bindingBefore.bind(accessFilename);
    const replayLifetime = createOperationLease("live", [() => {
      bindingBefore.assertUnchanged();
      return undefined;
    }], [offline]);
    let retainedReplay = false;
    try {
      // Recovery borrows the same account repository. Release transaction
      // custody before constructing the live owner with the settled binding.
      openIdentityTransaction(
        accounts,
        settings.statePath,
        replayLifetime.lease,
        authority,
        bindingBefore.value?.id,
        {
          checkpoint: options.recoveryCheckpoint,
          retain(transaction) {
            retain(transaction, replayLifetime.retire);
            retainedReplay = true;
          },
        },
      )?.close();
    } finally {
      if (!retainedReplay) replayLifetime.retire();
    }
    const signing = new SessionRepository(settings.instancePath);
    const sessions = new InstanceSessions(
      accounts,
      signing,
      serviceSettings(settings.instance).sessions,
      options.sessionClock,
    );
    const accessFile = new BoundFileStore(accessFilename);
    const accessBefore = accessFile.capture();
    const before = new IdentityBootstrap(accounts, sessions, {
      lease,
      legacy,
      first: settings.instance.accounts.first,
      assertSeedTarget() {
        if (accessBefore.raw !== null) throw new IdentityRecoveryError();
        accessFile.assertUnchanged(accessBefore);
        bindingBefore.assertUnchanged();
      },
    });
    custody.defer(() => before.dispose());
    if (before.state() === "fresh" && accessBefore.raw !== null) {
      throw new IdentityRecoveryError();
    }
    await before.provisionConfigured(options.seedCheckpoint);
    before.status();
    const bound = bindingBefore.bind(accessFilename);
    const binding = bound.value;
    const acl = new AclRepository(settings.statePath, binding.id, {
      accounts,
      declaredAdmin: settings.instance.vaults.entries.globnotes?.admin,
    });
    const recoveryLifetime = createOperationLease("recovery", [() => {
      bound.assertUnchanged();
      return undefined;
    }], [offline]);
    let retainedLive = false;
    custody.defer(() => {
      if (!retainedLive) recoveryLifetime.retire();
    });
    const transaction = new IdentityTransaction(accounts, acl, {
      vaultRoot: settings.statePath,
      lease,
      recoveryLease: recoveryLifetime.lease,
      checkpoint: options.transactionCheckpoint,
    });
    custody.defer(() => {
      try {
        transaction.close();
      } catch (error) {
        retain(transaction, recoveryLifetime.retire, recoveryLifetime.lease);
        retainedLive = true;
        throw error;
      }
    });
    const bootstrap = new IdentityBootstrap(accounts, sessions, {
      onSetupCommitted: options.onSetupCommitted,
      lease,
      legacy,
      first: settings.instance.accounts.first,
      target: { acl, root: settings.statePath },
      transaction,
    });
    custody.defer(() => bootstrap.dispose());
    bootstrap.status();
    const composition = createIdentityComposition({
      sessions,
      acl,
      vaultId: binding.id,
      config,
      plugins,
      lifetime: lease,
      setupStatus: () => bootstrap.status(),
      release: version,
    });
    const access = new VaultAccess(composition.authority, composition.vault);
    lease.assertCurrent();
    return Object.freeze({
      binding,
      accounts,
      signing,
      sessions,
      acl,
      transaction,
      bootstrap,
      composition,
      lifetime: lease,
      account: new OwnAccount(composition.authority),
      access,
      provisioning: new AccountProvisioning(access, transaction),
      bindActive(assertCurrent: (operationId?: string) => void) {
        if (assertActive) {
          throw new TypeError("Instance identity is already bound.");
        }
        lease.assertCurrent();
        assertCurrent();
        assertActive = assertCurrent;
      },
      close,
    });
  } catch (error) {
    retire();
    (await custody.releaseAll()).throwIfFailed(error);
    throw error;
  }
}
export type InstanceIdentity = Awaited<ReturnType<typeof openInstanceIdentity>>;

const pendingRegistryRecovery = new Map<string, () => Promise<void>>();

/** The registry, signing repository and account directory share one exclusive
 * instance owner. The live server receives stores, never recovery authority. */
export async function openRegistryIdentity(
  config: InstanceConfig,
  transactionCheckpoint?: (phase: IdentityCheckpoint) => void,
) {
  const paths = singleVaultPaths(config);
  const root = physicalStateRoot(paths.instancePath);
  const legacy = legacyIdentityCheck(paths, config.metadata.path);
  await pendingRegistryRecovery.get(root)?.();
  const custody = createOwnershipScope();
  const lockScope = createOwnershipScope();
  custody.defer(async () => (await lockScope.releaseAll()).throwIfFailed());
  try {
    const lock = await lockScope.acquire(
      () => acquireOfflineRecovery(paths.instancePath),
      (value) => value.close(),
    );
    const { authority } = lock.value;
    const recovery = assertOfflineRecovery(authority, paths.instancePath);
    const lifetime = createOperationLease("live", [() => undefined], [
      recovery,
    ]);
    custody.defer(lifetime.retire);
    const accounts = new AccountRepository(paths.instancePath);
    custody.defer(() => accounts.retireCredentials());
    const signing = new SessionRepository(paths.instancePath);
    if (
      (!accounts.initialized || signing.capture().persistence.raw === null) &&
      legacy()
    ) throw new IdentityMigrationRequired();
    const sessions = new InstanceSessions(
      accounts,
      signing,
      serviceSettings(config).sessions,
    );
    const registry = openVaultRegistry({
      config,
      accounts,
      signing,
      authority,
      transactionCheckpoint,
      assertRecoveredIdentity(hasPersistedAcl) {
        // Replay and orphan cleanup must finish before diagnosing a missing
        // participant. Stop before interpreting any vault ACL against it.
        const accountsAbsent = new BoundFileStore(
          `${accounts.root}/accounts.json`,
        ).capture().raw === null;
        const signingAbsent = signing.capture().persistence.raw === null;
        if (
          accountsAbsent && !signingAbsent ||
          accounts.initialized && signingAbsent ||
          accountsAbsent && signingAbsent && hasPersistedAcl()
        ) throw new IdentityRecoveryError();
      },
      retainIdentityRecovery(transaction, retire, lease) {
        const retained = createOwnershipScope();
        lockScope.transfer(lock, retained);
        retained.defer(retire);
        let closing: Promise<void> | undefined;
        const resume = () => {
          if (!closing) {
            transaction.recoverAfterShutdown(authority, lease!);
            transaction.close();
            closing = retained.releaseAll().then((report) =>
              report.throwIfFailed()
            ).finally(() => {
              if (pendingRegistryRecovery.get(root) === resume) {
                pendingRegistryRecovery.delete(root);
              }
            });
          }
          return closing;
        };
        pendingRegistryRecovery.set(root, resume);
      },
    });
    custody.defer(registry.close);
    return Object.freeze({
      registry,
      accounts,
      sessions,
      legacy,
      lifetime: lifetime.lease,
      async close() {
        (await custody.releaseAll()).throwIfFailed();
      },
    });
  } catch (error) {
    (await custody.releaseAll()).throwIfFailed(error);
    throw error;
  }
}
