// SPDX-License-Identifier: LGPL-3.0-only
/** The plugin source routes: one admission and body, then one operation of the
 * vault's `VaultSources`. */
import type { Context, PathfinderRequest } from "@pathfinder/pathfinder";
import type { VaultAuthorityLease } from "../auth/authority.ts";
import { isPluginSourceId } from "../config/schema.ts";
import {
  assertJsonRequest,
  controlFailure,
  readControlJson,
} from "../control_json.ts";
import { routeAuth } from "../vaults/route_adapters.ts";
import { requireVaultRequest } from "../vaults/routes.ts";
import type { Approvals } from "./access.ts";
import { PluginContractError, pluginId, record } from "./contracts.ts";
import { isInstalledSourceFingerprint } from "./installed_source.ts";
import {
  canonicalScopes,
  type PermissionDeclaration,
} from "./network_contracts.ts";
import { pluginVersion } from "./sources/registry.ts";
import type { InstallRequest, VaultSources } from "./vault_sources.ts";

const WHAT = "Plugin source requests";

/** The lease is taken before the body is read, and a body is read only from a
 * request that another website cannot make a browser send. */
export async function sourceControl(
  request: PathfinderRequest,
  context: Context | undefined,
  run: (
    sources: VaultSources,
    body: unknown,
    admitted: { lease: VaultAuthorityLease; signal: AbortSignal },
  ) => Promise<Response>,
): Promise<Response> {
  try {
    const lease = await routeAuth(context).lease(request._raw, "manageVault");
    const { bundle } = requireVaultRequest(context!);
    assertJsonRequest(request._raw, WHAT);
    const body = await readControlJson(request._raw, WHAT);
    lease.assertCurrent();
    return await run(bundle.pluginSources, body, {
      lease,
      signal: request._raw.signal,
    });
  } catch (error) {
    return controlFailure(error);
  }
}

function invalid(detail: string): never {
  throw new PluginContractError(422, "invalid_plugin_request", detail);
}

/** Exactly these fields, each read by its own rule. */
function fields<T>(
  input: unknown,
  rules: { readonly [K in keyof T]: (value: unknown, name: string) => T[K] },
): T {
  const raw = record(input, "request");
  for (const key of Object.keys(raw)) {
    if (!Object.hasOwn(rules, key)) invalid(`unknown field '${key}'`);
  }
  return Object.fromEntries(
    Object.entries<(value: unknown, name: string) => unknown>(rules).map((
      [name, read],
    ) => {
      if (!Object.hasOwn(raw, name)) invalid(`'${name}' is missing`);
      return [name, read(raw[name], name)];
    }),
  ) as T;
}

const source = (value: unknown): string =>
  isPluginSourceId(value) ? value : invalid("'source' must be a source ID");
const commit = (value: unknown): string =>
  typeof value === "string" ? value : invalid("'commit' must be a string");
const fingerprint = (value: unknown, name: string): string =>
  isInstalledSourceFingerprint(value)
    ? value
    : invalid(`'${name}' must be a fingerprint`);
const orNull =
  <T>(read: (value: unknown, name: string) => T) =>
  (value: unknown, name: string): T | null =>
    value === null ? null : read(value, name);
const version = (value: unknown, name: string): string => {
  try {
    return pluginVersion(value, `'${name}'`);
  } catch (error) {
    return invalid((error as Error).message);
  }
};
const flag = (value: unknown, name: string): boolean =>
  typeof value === "boolean" ? value : invalid(`'${name}' must be a boolean`);
const revision = (value: unknown, name: string): number =>
  Number.isSafeInteger(value) && Number(value) >= 0
    ? Number(value)
    : invalid(`'${name}' must be a revision`);
const words = (value: unknown, name: string): string =>
  typeof value === "string" ? value : invalid(`'${name}' must be a string`);
/** As reviews return them: a list of scopes, not the manifest's short forms. */
const scopes = (value: unknown, name: string) =>
  Array.isArray(value) && value.every((one) => typeof one === "object")
    ? canonicalScopes(value)
    : invalid(`'${name}' must be a list of addresses`);
const allow = (value: unknown): PermissionDeclaration =>
  fields<PermissionDeclaration>(value, { network: scopes, imports: scopes });
const shown = (value: unknown): Approvals =>
  fields<Approvals>(value, {
    allowNetwork: flag,
    network: scopes,
    imports: scopes,
  });

export const browseRequest = (input: unknown) =>
  fields<{ source: string }>(input, { source });

/** A version at the source, or one that is stored. */
export function reviewRequest(
  input: unknown,
):
  | { source: string; commit: string; id: string }
  | { id: string; fingerprint: string } {
  return Object.hasOwn(record(input, "request"), "fingerprint")
    ? fields(input, { id: pluginId, fingerprint })
    : fields(input, { source, commit, id: pluginId });
}

export const installRequest = (input: unknown) =>
  fields<InstallRequest>(input, {
    source,
    commit,
    id: pluginId,
    expected: orNull(version),
    accepted: orNull(fingerprint),
    allow,
    shown,
  });

export const acceptRequest = (input: unknown) =>
  fields<{
    id: string;
    fingerprint: string;
    revision: number;
    signature: string;
    allow: PermissionDeclaration;
    shown: Approvals;
  }>(input, {
    id: pluginId,
    fingerprint,
    revision,
    signature: words,
    allow,
    shown,
  });
