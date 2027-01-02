// SPDX-License-Identifier: LGPL-3.0-only
/** What one version of a plugin may do and another may not. The review shows
 * it as new, and an update that an Admin does not look at may have none. */
import type { FilesystemGrant, PluginManifest } from "./manifest.ts";
import type { HookName } from "./contracts.ts";
import { isBlocking } from "./guards.ts";
import {
  type Kind,
  type PermissionDeclaration,
  type Scope,
  scopeCovers,
  scopesCover,
  unionScopes,
} from "./network_contracts.ts";
import { staticRequests } from "./network_requests.ts";

export type Access =
  | { readonly kind: Kind; readonly scope: Scope }
  | {
    readonly kind: "files";
    readonly list: "read" | "write";
    /** Through the server, not by the plugin's own file calls. */
    readonly mediated: boolean;
    readonly grant: FilesystemGrant;
  }
  | { readonly kind: "hook"; readonly hook: HookName }
  | {
    readonly kind: "browser-code";
    readonly part: "editor" | "app" | "styles";
  }
  | {
    readonly kind: "server-code";
    readonly part: "rendering" | "service" | "endpoints";
  }
  | { readonly kind: "sync" }
  | {
    readonly kind: "keeps-versions";
    /** The added file types, or true for every file. */
    readonly extensions: true | readonly string[];
  };

/** `present` is missing when the vault runs no readable version. */
type Compare = (
  present: PluginManifest | undefined,
  next: PluginManifest,
) => readonly Access[];
/** One decision for each field: a new one does not pass the type check. */
type Decisions<T> = Readonly<Record<keyof T, Compare>>;

const notAccess: Compare = () => [];
const inEvery = <T>(decisions: Decisions<T>): Compare => (present, next) =>
  Object.values<Compare>(decisions).flatMap((more) => more(present, next));
const same = (left: unknown, right: unknown) =>
  JSON.stringify(left) === JSON.stringify(right);

/** A part that the next version has and the present one has not. */
const part =
  (access: Access, has: (manifest: PluginManifest) => unknown): Compare =>
  (present, next) => has(next) && !(present && has(present)) ? [access] : [];

/** Whether the vault allowed an address does not matter here. */
const addresses = (kind: Kind): Compare => (present, next) => {
  const covered = staticRequests(present)[kind];
  return staticRequests(next)[kind]
    .filter((scope) => !scopesCover(covered, scope))
    .map((scope) => ({ kind, scope }));
};

/** The declared field that a grant takes its folder from. */
function fieldOf(manifest: PluginManifest, grant: FilesystemGrant) {
  if (typeof grant === "string") return undefined;
  const { page, key } = grant.settings;
  return manifest.settings.find(({ id }) => id === page)?.fields
    .find((field) => field.key === key);
}

const grants = (
  list: "read" | "write",
  mediated: boolean,
  of: (manifest: PluginManifest) => readonly FilesystemGrant[],
): Compare =>
(present, next) =>
  of(next).filter((grant) =>
    !present || !of(present).some((one) => same(one, grant)) ||
    !same(fieldOf(present, grant), fieldOf(next, grant))
  ).map((grant) => ({ kind: "files", list, mediated, grant }));

/** Events name files outside a plugin's grants, with their times. That tells
 * nothing new to a plugin that may read the whole vault. */
export const readsWholeVault = ({ capabilities }: PluginManifest) =>
  capabilities.read.includes("vault");

const hooks: Compare = (present, next) =>
  next.hooks.filter((hook) =>
    !present ||
    !present.hooks.includes(hook) &&
      (isBlocking(hook) || !readsWholeVault(present))
  ).map((hook) => ({ kind: "hook", hook }));

const versioning: Compare = (present, next) => {
  if (!next.versioning) return [];
  const { extensions } = next.versioning;
  const kept = present?.versioning;
  if (kept && !kept.extensions) return [];
  if (!extensions) return [{ kind: "keeps-versions", extensions: true }];
  const added = extensions.filter((one) => !kept?.extensions?.includes(one));
  return added.length ? [{ kind: "keeps-versions", extensions: added }] : [];
};

const SYNC: Access = { kind: "sync" };
const DRIVER: Decisions<NonNullable<PluginManifest["driver"]>> = {
  entry: part(SYNC, ({ driver }) => driver),
  apiVersion: (present, next) =>
    present?.driver && next.driver &&
      present.driver.apiVersion !== next.driver.apiVersion
      ? [SYNC]
      : [],
  capabilities: (present, next) =>
    present?.driver && next.driver &&
      !same(present.driver.capabilities, next.driver.capabilities)
      ? [SYNC]
      : [],
  // An Admin has to fill them in.
  settings: notAccess,
  secrets: notAccess,
};

const RUNTIME: Decisions<PluginManifest["runtime"]> = {
  server: part(
    { kind: "server-code", part: "service" },
    ({ runtime }) => runtime.server,
  ),
  client: part(
    { kind: "browser-code", part: "app" },
    ({ runtime }) => runtime.client,
  ),
  restartSafe: notAccess,
};

const mediated = {
  read: grants("read", true, (m) => m.capabilities.filesystem?.read ?? []),
  write: grants("write", true, (m) => m.capabilities.filesystem?.write ?? []),
} satisfies Decisions<
  NonNullable<PluginManifest["capabilities"]["filesystem"]>
>;
const CAPABILITIES: Decisions<PluginManifest["capabilities"]> = {
  network: addresses("network"),
  imports: addresses("imports"),
  read: grants("read", false, (m) => m.capabilities.read),
  write: grants("write", false, (m) => m.capabilities.write),
  filesystem: inEvery(mediated),
};

const MANIFEST: Decisions<PluginManifest> = {
  capabilities: inEvery(CAPABILITIES),
  hooks,
  hasClient: part(
    { kind: "browser-code", part: "editor" },
    ({ hasClient }) => hasClient,
  ),
  hasStyles: part(
    { kind: "browser-code", part: "styles" },
    ({ hasStyles }) => hasStyles,
  ),
  entry: part({ kind: "server-code", part: "rendering" }, ({ entry }) => entry),
  runtime: inEvery(RUNTIME),
  hasEndpoints: part(
    { kind: "server-code", part: "endpoints" },
    ({ hasEndpoints }) => hasEndpoints,
  ),
  driver: inEvery(DRIVER),
  versioning,
  // It needs a grant for the whole vault.
  changes: notAccess,
  // A folder setting counts where a grant names it.
  settings: notAccess,
  id: notAccess,
  name: notAccess,
  version: notAccess,
  author: notAccess,
  source: notAccess,
  license: notAccess,
  clientEntry: notAccess,
  dir: notAccess,
};

/** Each access that `next` has and `present` has not. Everything, if the vault
 * runs no readable version. */
export const moreAccess: Compare = inEvery(MANIFEST);

const KINDS: readonly Kind[] = ["network", "imports"];

/** What a vault approved for a plugin, with its master switch. */
export interface Approvals extends PermissionDeclaration {
  readonly allowNetwork: boolean;
}
export const sameApprovals = (left: Approvals, right: Approvals): boolean =>
  left.allowNetwork === right.allowNetwork &&
  KINDS.every((kind) => same(left[kind], right[kind]));

export const noConnections = (): PermissionDeclaration => ({
  network: [],
  imports: [],
});
/** The addresses in `scopes` that `covers` does not allow. */
export const uncovered = (
  scopes: PermissionDeclaration,
  covers: PermissionDeclaration,
): PermissionDeclaration => {
  const of = (kind: Kind) =>
    scopes[kind].filter((scope) => !scopesCover(covers[kind], scope));
  return { network: of("network"), imports: of("imports") };
};
export const isNone = ({ network, imports }: PermissionDeclaration) =>
  !network.length && !imports.length;

/** The approvals once an Admin allowed exactly `allow` of the addresses in a
 * manifest. The others, which the plugin asked for while it was running, stay.
 * One of them that also covers an address the Admin did not allow goes. */
export function approvalsWith(
  now: Approvals,
  allow: PermissionDeclaration,
  manifest: PluginManifest,
): Approvals {
  const requested = staticRequests(manifest);
  const blocked = uncovered(requested, allow);
  const of = (kind: Kind) =>
    unionScopes(
      allow[kind],
      now[kind].filter((scope) =>
        !requested[kind].some((one) => same(one, scope)) &&
        !blocked[kind].some((one) => scopeCovers(scope, one))
      ),
    );
  return {
    allowNetwork: now.allowNetwork || !isNone(allow),
    network: of("network"),
    imports: of("imports"),
  };
}
