// SPDX-License-Identifier: LGPL-3.0-only
/** Who may store a plugin version on this server. Nobody else can: the store
 * takes only what is issued here. */
import { AdmissionRefusal } from "../auth/admission_refusal.ts";
import {
  assertVaultAuthorityOperation,
  type VaultAuthorityLease,
} from "../auth/authority.ts";
import type { InstanceSessions } from "../auth/sessions.ts";
import {
  assertOperationLease,
  createOperationLease,
  type OperationLease,
} from "../operation_lease.ts";
import { sourceAddress, type SourceAddresses } from "./sources/address.ts";

export interface PluginInstallationPolicy {
  readonly sessions: InstanceSessions;
  sources(): SourceAddresses;
}

declare const storeBrand: unique symbol;
export interface StoreAuthority {
  readonly [storeBrand]: true;
  /** Ends with the right to store. */
  readonly lease: OperationLease<"live">;
}
/** What is about to be stored, as the store knows it now. */
export interface StoreTarget {
  readonly id: string;
  readonly sourceId: string;
  /** The source that owns the ID on this server. */
  readonly owner: string | undefined;
  /** It replaces the damaged copy of a stored version. */
  readonly repair: boolean;
}
interface IssuedRule {
  /** Throws unless it may store anything of this source now. */
  from(sourceId: string, policy: PluginInstallationPolicy): void;
  allows(target: StoreTarget): boolean;
}
const issued = new WeakMap<StoreAuthority, IssuedRule>();

function issue(
  lease: OperationLease<"live">,
  rule: IssuedRule,
): StoreAuthority {
  const authority = Object.freeze({ lease }) as StoreAuthority;
  issued.set(authority, rule);
  return authority;
}

function notPermitted(): never {
  throw new AdmissionRefusal("operation_not_permitted");
}

/** A live Admin of a vault. No generic Edit or outcome lease. */
export function adminAuthority(owner: VaultAuthorityLease): StoreAuthority {
  return issue(owner.lease, {
    from(_sourceId, { sessions }) {
      assertVaultAuthorityOperation(owner, "manageVault", sessions);
      if (
        owner.principal.kind !== "account" ||
        owner.principal.passwordChangeRequired
      ) notPermitted();
    },
    allows: () => true,
  });
}

/** A vault's own setting, without anyone present. It stores newer versions of
 * one plugin, from the source that owns it on this server: never a new plugin. */
export function standingAuthority({ id, sourceId, assertWanted }: {
  readonly id: string;
  readonly sourceId: string;
  /** Throws when no vault wants it. Asked until the version is stored. */
  assertWanted(): void;
}): { readonly authority: StoreAuthority; retire(): void } {
  const { lease, retire } = createOperationLease("live", [() => {
    assertWanted();
  }]);
  const authority = issue(lease, {
    from(source) {
      if (source !== sourceId) notPermitted();
      assertOperationLease(lease, "live");
    },
    allows: (target) =>
      target.id === id && target.owner === sourceId && !target.repair,
  });
  return Object.freeze({ authority, retire: () => void retire() });
}

/** The part of the rule that is known before the package was read. */
export function assertMayStoreFrom(
  authority: StoreAuthority,
  sourceId: string,
  policy: PluginInstallationPolicy,
): void {
  (issued.get(authority) ?? notPermitted()).from(sourceId, policy);
  // Throws unless the operator allows the source and gave it an address.
  sourceAddress(policy.sources(), sourceId);
}

/** The one rule for storing, asked again in the last step. */
export function assertMayStore(
  authority: StoreAuthority,
  target: StoreTarget,
  policy: PluginInstallationPolicy,
): void {
  if (!issued.get(authority)?.allows(target)) notPermitted();
  assertMayStoreFrom(authority, target.sourceId, policy);
}
