// SPDX-License-Identifier: LGPL-3.0-only
import { join, resolve } from "@std/path";
import { isVaultName } from "../../shared/vault_urls.ts";
export { isVaultName } from "../../shared/vault_urls.ts";
import { isPluginSourceId } from "./schema.ts";

/** No filesystem inspection, creation, discovery or relocation. */
export function instanceMetadataPath(base: string, metadata: string): string {
  return metadata ? resolve(metadata, "_") : resolve(base, ".globnotes");
}
export function vaultMetadataPath(
  notes: string,
  metadata: string,
  name: string,
): string {
  if (!isVaultName(name)) {
    throw new Error(`Invalid or reserved vault name: ${name}`);
  }
  return metadata ? resolve(metadata, name) : resolve(notes, ".globnotes");
}
export function vaultConfigPath(
  notes: string,
  metadata: string,
  name: string,
): string {
  return join(vaultMetadataPath(notes, metadata, name), "config.toml");
}
export function escapeVaultName(name: string): string {
  if (!isVaultName(name)) {
    throw new Error(`Invalid or reserved vault name: ${name}`);
  }
  return escapeName(name);
}
export function decodeVaultName(encoded: string): string | null {
  const name = decodeName(encoded);
  return isVaultName(name) && escapeVaultName(name) === encoded ? name : null;
}
export function escapePluginSourceId(id: string): string {
  if (!isPluginSourceId(id) || id.includes("-")) {
    throw new Error(`Plugin source ID has no environment spelling: ${id}`);
  }
  return escapeName(id);
}
export function decodePluginSourceId(encoded: string): string | null {
  const id = decodeName(encoded);
  return isPluginSourceId(id) && !id.includes("-") &&
      escapePluginSourceId(id) === encoded
    ? id
    : null;
}
function escapeName(name: string): string {
  return name.toUpperCase().replaceAll("_", "__");
}
function decodeName(encoded: string): string {
  return encoded.replaceAll("__", "_").toLowerCase();
}
