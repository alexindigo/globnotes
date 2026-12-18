// SPDX-License-Identifier: LGPL-3.0-only
import type { AccountIdentity } from "../accounts.ts";
import { IdentityStateError } from "../records.ts";
import type { AccessLevel } from "../acl.ts";
import {
  definePublicationPeerPair,
  settledPublication,
} from "../../config/internal/participant_completion.ts";

interface AclParticipantBinding {
  readonly kind: "initial" | "grant";
  readonly credentials: object;
  readonly account: AccountIdentity;
  readonly vaultId: string;
  readonly level: AccessLevel;
  readonly updateId: string;
  readonly actorId: string;
}
const issued = new WeakMap<object, AclParticipantBinding>();
const recoveredOwners = new WeakMap<object, object>();

type CreatorBinding = Readonly<{ credentials: object; accountId: string }>;
const setupPair = definePublicationPeerPair(
  (account: CreatorBinding, access: CreatorBinding) =>
    account.credentials === access.credentials &&
    account.accountId === access.accountId,
);
const signingPair = definePublicationPeerPair(
  (account: CreatorBinding, signing: CreatorBinding) =>
    account.credentials === signing.credentials &&
    account.accountId === signing.accountId,
);
const initialSigning = new WeakMap<object, CreatorBinding>();
export const registerAccountOnlyParticipant = signingPair.left;
export function registerInitialSigningParticipant(
  participant: object,
  binding: CreatorBinding,
): void {
  signingPair.right(participant, binding);
  initialSigning.set(participant, Object.freeze({ ...binding }));
}
const grantPair = definePublicationPeerPair(
  (receiptedGrant: object, actualGrant: object) =>
    receiptedGrant === actualGrant,
);
export const registerInitialAccountParticipant = setupPair.left;
export const registerRecipientAccountParticipant = grantPair.left;
const recoveryPair = definePublicationPeerPair(
  (expectedAcl: object, actualAcl: object) => expectedAcl === actualAcl,
);
export const registerRecoveredAccountParticipant = recoveryPair.left;
const recoverySigningPair = definePublicationPeerPair(
  (expectedSigning: object, actualSigning: object) =>
    expectedSigning === actualSigning,
);
export const registerAccountRecoveredSigningPeer = recoverySigningPair.left;
const recoveredSigningOwners = new WeakMap<object, object>();
export function registerRecoveredSigningParticipant(
  participant: object,
  credentials: object,
): void {
  recoverySigningPair.right(participant, participant);
  recoveredSigningOwners.set(participant, credentials);
}

export function assertRecoveredSigningOwner(
  participant: object,
  credentials: object,
): void {
  if (recoveredSigningOwners.get(participant) !== credentials) {
    throw new IdentityStateError();
  }
}

/** Only the actual ACL repository registers these domain facts, after native
 * participant preparation. Workflows cannot certify an arbitrary grant. */
export function registerAccountAclParticipant(
  participant: object,
  binding: AclParticipantBinding,
): void {
  if (issued.has(participant)) throw new IdentityStateError();
  if (binding.kind === "initial") {
    setupPair.right(participant, {
      credentials: binding.credentials,
      accountId: binding.account.id,
    });
  } else {
    grantPair.right(participant, participant);
  }
  issued.set(participant, Object.freeze({ ...binding }));
}
/** Recovery validates the exact recorded ACL through its repository, not an
 * in-memory enrollment. It cannot be used as a new setup-proof ACL. */
export function registerRecoveredAclParticipant(
  participant: object,
  credentials: object,
): void {
  if (recoveredOwners.has(participant)) throw new IdentityStateError();
  recoveryPair.right(participant, participant);
  recoveredOwners.set(participant, credentials);
}
export function assertRecoveredAclOwner(
  participant: object,
  credentials: object,
): void {
  if (recoveredOwners.get(participant) !== credentials) {
    throw new IdentityStateError();
  }
}
export function accountAclParticipant(
  participant: object,
  credentials: object,
  accountId: string,
) {
  const binding = issued.get(participant);
  if (
    !binding || binding.credentials !== credentials ||
    binding.account.id !== accountId
  ) throw new IdentityStateError();
  return binding;
}

/** Native completion checks both bindings; the ACL must be this set's exact
 * live creator grant, not a recovered or separately settled participant. */
export function assertSettledInitialAccountPair(
  account: object,
  acl: object,
  credentials: object,
  accountId: string,
  signing?: object,
): void {
  const binding = accountAclParticipant(acl, credentials, accountId);
  const { members } = settledPublication(account);
  if (
    binding.kind !== "initial" || binding.account.passwordChangeRequired ||
    members.length !== (signing ? 3 : 2) || !members.includes(account) ||
    !members.includes(acl)
  ) throw new IdentityStateError();
  if (signing) {
    assertInitialSigning(signing, credentials, binding.account, members);
  }
}

function assertInitialSigning(
  signing: object,
  credentials: object,
  creator: AccountIdentity,
  members: readonly object[],
): void {
  const binding = initialSigning.get(signing);
  if (
    binding?.credentials !== credentials || binding.accountId !== creator.id ||
    creator.passwordChangeRequired || !members.includes(signing)
  ) throw new IdentityStateError();
}

export function assertSettledAccountOnlyPair(
  account: object,
  signing: object,
  credentials: object,
  creator: AccountIdentity,
): void {
  const { members } = settledPublication(account);
  if (members.length !== 2 || !members.includes(account)) {
    throw new IdentityStateError();
  }
  assertInitialSigning(signing, credentials, creator, members);
}
