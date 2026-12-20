// SPDX-License-Identifier: LGPL-3.0-only
import { shallowRef } from "vue";
import { identityOwnerKey } from "./appSessionPolicy.js";

const binding = shallowRef();

/** Only composition installs a scope. Undefined denotes the legacy path;
 * null denotes an active instance with no selected vault. */
export function bindVaultPreferences(prefix, projection) {
  const owner = { prefix, projection };
  binding.value = owner;
  return () => { if (binding.value === owner) binding.value = undefined; };
}

export function vaultPreferenceKey(key) {
  const owner = binding.value;
  if (!owner) return key;
  const identity = owner.projection();
  if (!identity?.vaultId) return null;
  return `globnotes:vault-preferences:${JSON.stringify([owner.prefix, identityOwnerKey(identity), key])}`;
}

export function readVaultPreference(key, storage = localStorage) {
  const target = vaultPreferenceKey(key);
  return target === null ? null : storage.getItem(target);
}

export function writeVaultPreference(key, value, storage = localStorage) {
  const target = vaultPreferenceKey(key);
  if (target !== null) storage.setItem(target, value);
}

export function lastVaultStorageKey(prefix, accountId) {
  return `globnotes:last-vault:${JSON.stringify([prefix ?? "", accountId ?? "guest"])}`;
}

export function readLastVault(prefix, accountId, storage) {
  try {
    // Resolve the default inside the try: the browser's getter can throw.
    const value = (storage ?? localStorage)?.getItem(lastVaultStorageKey(prefix, accountId));
    return typeof value === "string" && value.length > 0 ? value : null;
  } catch {
    return null;
  }
}

export function writeLastVault(prefix, accountId, vaultId, storage) {
  if (typeof vaultId !== "string" || !vaultId) return;
  try {
    (storage ?? localStorage)?.setItem(lastVaultStorageKey(prefix, accountId), vaultId);
  } catch {
    // The route has already committed; browser storage is optional.
  }
}

export function clearLastVault(prefix, accountId, storage) {
  try {
    (storage ?? localStorage)?.removeItem(lastVaultStorageKey(prefix, accountId));
  } catch {
    // Browser storage is optional.
  }
}
