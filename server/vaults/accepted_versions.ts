// SPDX-License-Identifier: LGPL-3.0-only
/** Which stored plugin versions some vault still runs, read before any vault
 * opens. */
import { join } from "@std/path";
import { validateAcl } from "../auth/acl.ts";
import { BoundFileStore } from "../config/file_store.ts";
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

/** The folder that is there now belongs to this vault. A readable folder alone
 * proves nothing: it can be the empty mount point of a disk that is missing. */
function hasOwnMetadata({ id, metadata }: VaultRecord): boolean {
  const root = observeRoot(metadata.configured, true);
  if (!root.readable || !matchesObservedRoot(metadata.canonical, root)) {
    return false;
  }
  const { raw } = new BoundFileStore(join(root.configured, "access.json"))
    .capture();
  // Throws when the file belongs to another vault.
  return raw !== null && validateAcl(JSON.parse(raw), id).vaultId === id;
}

/** Undefined when the vault's choices are not known. */
function acceptedBy(
  vault: VaultRecord,
  active: Snapshot["active"],
): readonly string[] | undefined {
  if (vault.state === "active") {
    const entry = active.find(({ record }) => record.id === vault.id);
    if (!entry?.available) return undefined;
  }
  try {
    const accepted = PluginPolicyStore.acceptedFingerprints(
      vault.metadata.configured,
    );
    if (accepted) return accepted;
    // A missing policy means "accepts nothing" for a new vault, which has no
    // metadata folder until it is opened, and else only in its own folder.
    const isNew = vault.state === "active" && !vault.metadataObserved;
    return isNew || hasOwnMetadata(vault) ? [] : undefined;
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
