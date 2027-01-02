// SPDX-License-Identifier: LGPL-3.0-only
import { AdmissionRefusal } from "../auth/admission_refusal.ts";
import {
  assertVaultAuthorityOperation,
  type VaultAuthorityLease,
} from "../auth/authority.ts";
import type { InstanceSessions } from "../auth/sessions.ts";
import { sourceAddress, type SourceAddresses } from "./sources/address.ts";

export interface PluginInstallationPolicy {
  readonly sessions: InstanceSessions;
  sources(): SourceAddresses;
}

/** One host-only admission/final-effect rule. No generic Edit or outcome lease. */
export function assertMayInstallOrUpdate(
  owner: VaultAuthorityLease,
  sourceId: string,
  policy: PluginInstallationPolicy,
): undefined {
  assertVaultAuthorityOperation(owner, "manageVault", policy.sessions);
  if (
    owner.principal.kind !== "account" || owner.principal.passwordChangeRequired
  ) {
    throw new AdmissionRefusal("operation_not_permitted");
  }
  // Throws unless the operator allows the source and gave it an address.
  sourceAddress(policy.sources(), sourceId);
}
