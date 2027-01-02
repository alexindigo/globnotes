// SPDX-License-Identifier: LGPL-3.0-only
/** Which stored plugin versions some vault still runs, read before any vault
 * opens. */
import { PluginPolicyStore } from "../plugins/data.ts";
import { matchesObservedRoot, observeRoot } from "./layout.ts";
import type { VaultRecord, VaultRegistry } from "./registry.ts";

type Snapshot = Pick<
  ReturnType<VaultRegistry["snapshot"]>,
  "vaults" | "active"
>;
export type AcceptedVersions =
  | { readonly fingerprints: ReadonlySet<string> }
  /** The name of the first vault whose choices are not known. */
  | { readonly unreadable: string };

/** The vault's own metadata folder is there now. A missing one proves nothing:
 * its disk may not be mounted. */
function hasOwnMetadata({ metadata }: VaultRecord): boolean {
  const root = observeRoot(metadata.configured, true);
  return root.identity !== null && root.readable &&
    matchesObservedRoot(metadata.canonical, root);
}

/** Undefined when the vault's choices are not known. */
function acceptedBy(
  vault: VaultRecord,
  active: Snapshot["active"],
): string[] | undefined {
  if (vault.state === "active") {
    const entry = active.find(({ record }) => record.id === vault.id);
    if (!entry?.available) return undefined;
  }
  // A new vault has no metadata folder until it is opened.
  const isNew = vault.state === "active" && !vault.metadataObserved;
  try {
    const accepted = PluginPolicyStore.acceptedFingerprints(
      vault.metadata.configured,
    );
    // Only now does a policy that does not exist mean "accepts nothing".
    return isNew || hasOwnMetadata(vault) ? accepted : undefined;
  } catch {
    return undefined;
  }
}

export function acceptedVersions(
  { vaults, active }: Snapshot,
): AcceptedVersions {
  const fingerprints = new Set<string>();
  for (const vault of vaults) {
    const accepted = acceptedBy(vault, active);
    if (!accepted) return { unreadable: vault.name };
    for (const fingerprint of accepted) fingerprints.add(fingerprint);
  }
  return { fingerprints };
}
