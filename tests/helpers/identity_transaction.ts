// SPDX-License-Identifier: LGPL-3.0-only
import { AclRepository } from "../../server/auth/acl.ts";
import { IdentityTransaction } from "../../server/auth/transaction.ts";
import { createOperationLease } from "../../server/operation_lease.ts";
import { preparationContext } from "./account_preparation.ts";
import { directoryNames } from "./directory_names.ts";
import { identityScratch, UPDATE, VAULT_A } from "./identity.ts";
import type { FixtureScope } from "./fixture_scope.ts";

export const transactionScratch = identityScratch;
export function stagedIdentityFile(
  root: string,
  field: string,
  owner = root,
): string {
  const scratch = transactionScratch(root, owner);
  for (const name of directoryNames(scratch)) {
    const file = `${scratch}/${name}`;
    if (Object.hasOwn(JSON.parse(Deno.readTextFileSync(file)), field)) {
      return file;
    }
  }
  throw new Error(`No staged identity file with field ${field}`);
}

export function identityRecoveryLease(scope: FixtureScope) {
  const recovery = createOperationLease("recovery", [() => undefined]);
  scope.defer(() => recovery.retire());
  return recovery.lease;
}

/** Inject a close failure only for the synchronous registry shutdown scenario. */
export function withIdentityCloseFailure(fault: Error, run: () => void): void {
  const close = IdentityTransaction.prototype.close;
  IdentityTransaction.prototype.close = () => {
    throw fault;
  };
  try {
    run();
  } finally {
    IdentityTransaction.prototype.close = close;
  }
}

/** Domain fixture composition only; P03 owns the supplied root and every owner. */
export function transactionContext(
  root: string,
  scope?: FixtureScope,
  checkpoint?: (phase: string) => void,
  vaultRoot = `${root}/vault`,
) {
  const f = preparationContext(root, {});
  scope?.defer(() => f.accounts.retireCredentials());
  scope?.defer(() => f.retire());
  const lifetime = createOperationLease("live", [() => undefined]);
  scope?.defer(() => lifetime.retire());
  const acl = new AclRepository(vaultRoot, VAULT_A, { accounts: f.accounts });
  const transaction = new IdentityTransaction(f.accounts, acl, {
    vaultRoot,
    lease: lifetime.lease,
    checkpoint,
  });
  scope?.defer(() => transaction.close());
  const prepareStage = async () => {
    f.accounts.prepareParents();
    acl.prepareParents();
    const prepared = await f.accounts.credentials.prepareInitialAccount(
      f.authority("initial"),
      f.request(),
    );
    return (lease = lifetime.lease) => {
      const before = f.accounts.capture();
      const parts = transaction.prepareInitial(
        prepared,
        "view",
        acl.capture(),
        lease,
        UPDATE,
      );
      scope?.defer(() => parts.discard());
      return {
        before,
        parts,
        identity: prepared.identity,
        meta: {
          kind: "setup" as const,
          operationId: UPDATE,
          actorId: prepared.identity.id,
          vaultId: VAULT_A,
        },
      };
    };
  };
  return {
    ...f,
    acl,
    transaction,
    lease: lifetime.lease,
    retire: () => {
      transaction.close();
      lifetime.retire();
      f.retire();
    },
    prepareStage,
    stage: async () => (await prepareStage())(),
  };
}
