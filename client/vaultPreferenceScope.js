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
