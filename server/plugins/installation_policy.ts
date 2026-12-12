// SPDX-License-Identifier: LGPL-3.0-only
import { AdmissionRefusal } from "../auth/admission_refusal.ts";
import {
  assertVaultAuthorityOperation,
  type VaultAuthorityLease,
} from "../auth/authority.ts";
import type { InstanceSessions } from "../auth/sessions.ts";
import { isPluginSourceId } from "../config/schema.ts";

export interface PluginInstallationPolicy {
  readonly sessions: InstanceSessions;
  /** Trusted source producers only. A configured ID does not register one. */
  known(sourceId: string): boolean;
  allowed(): readonly string[];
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
  if (
    !isPluginSourceId(sourceId) || !policy.known(sourceId) ||
    !policy.allowed().includes(sourceId)
  ) throw new AdmissionRefusal("operation_not_permitted");
}
