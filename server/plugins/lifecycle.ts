// SPDX-License-Identifier: LGPL-3.0-only

/** Access-policy epochs, the short commit gate, mediated file grants and
 * external-observation routing. No storage or endpoint imports — the
 * composition root injects adapters. */

import * as path from "@std/path";
import type { GlobalConfig } from "../config.ts";
import type { ActionReceipt, OperationFact } from "./contracts.ts";
import type { PluginManifest } from "./manifest.ts";
import {
  asReservedRoots,
  type DirectoryIdentity,
  hasReservedRequestedSegment,
  hasReservedSegment,
  isForeignVaultTarget,
  type ReservedRoots,
} from "../hub/reserved_roots.ts";
import { OperationError } from "./errors.ts";
import { assertNoVaultGrantSymlinks } from "../hub/vault_fs.ts";
import type { ViewerAuthority } from "../auth/authority.ts";
import {
  type AuthorityCallback,
  type AuthorityReadContext,
  readAuthorityState,
} from "../auth/authority_context.ts";

export type ForeignVaultRoots = () => readonly DirectoryIdentity[];

/** Share one lazy registry observation within a synchronous projection. */
export function snapshotForeignVaultRoots(
  load?: ForeignVaultRoots,
): ForeignVaultRoots | undefined {
  if (!load) return undefined;
  let observation:
    | { roots: readonly DirectoryIdentity[] }
    | { error: unknown }
    | undefined;
  return function observedForeignVaultRoots() {
    if (!observation) {
      try {
        observation = { roots: load() };
      } catch (error) {
        observation = { error };
      }
    }
    if ("error" in observation) throw observation.error;
    return observation.roots;
  };
}

/** Host-only HTTP authority, captured before body/preparation/queue awaits.
 * Credentials and assertion closures never enter facts or Worker envelopes. */
export interface NoteMutationLease {
  readonly viewer?: ViewerAuthority;
  readonly epoch: number;
  assertCurrent(operationId?: string): void;
}

export interface RequesterAuthority {
  readonly viewer?: ViewerAuthority;
  readonly pluginId: string;
  readonly generation: string;
  current(): boolean;
  authorize(paths: readonly string[], operationId?: string): void;
  canPrune(path: string): boolean;
  resolve(path: string): string;
}

/** Host-only activation-bound lease; never accepted from plugin action args. */
export function requesterAuthority(
  manifest: PluginManifest,
  vaultPath: string,
  statePath: string | ReservedRoots,
  generation: string,
  current: () => boolean,
  viewer?: ViewerAuthority,
  foreignVaultRoots?: ForeignVaultRoots,
): RequesterAuthority {
  const grants = structuredClone(manifest.capabilities.write);
  const covers = (target: string) =>
    resolveMediatedGrant(
      vaultPath,
      target,
      grants,
      statePath,
      foreignVaultRoots,
    )
      .resolved;
  return Object.freeze({
    pluginId: manifest.id,
    generation,
    viewer,
    current,
    resolve(target: string) {
      return covers(target);
    },
    authorize(paths: readonly string[], operationId?: string) {
      viewer?.assertCurrent("editNotes");
      if (!current()) {
        throw new OperationError(
          409,
          "plugin_generation_revoked",
          "Plugin requester revoked before effects; no mutation was started.",
          { operationId },
        );
      }
      try {
        for (const target of paths) covers(target);
      } catch {
        throw new OperationError(
          403,
          "plugin_permission_denied",
          "Mutation effects exceed the plugin's declared write grants.",
          { operationId },
        );
      }
    },
    canPrune(target: string) {
      try {
        covers(target);
        viewer?.assertCurrent("editNotes");
        return current();
      } catch {
        return false;
      }
    },
  });
}

/** One disclosure function for receipt queries and both completion routes. */
export function projectActionReceipt(
  manifest: PluginManifest,
  vaultPath: string,
  statePath: string | ReservedRoots,
  receipt: ActionReceipt,
  foreignVaultRoots?: ForeignVaultRoots,
): ActionReceipt {
  const clone = structuredClone(receipt);
  const result = clone.result as {
    path?: string;
    content?: string;
    title?: string;
    contentAvailable?: boolean;
    movedFiles?: { oldPath: string; newPath: string }[];
  } | null;
  if (result && typeof result.path === "string") {
    const covers = (target: string) =>
      readGrantCovers(
        manifest,
        vaultPath,
        statePath,
        target,
        foreignVaultRoots,
      );
    if (!covers(result.path + ".md")) {
      delete result.content;
      delete result.title;
      delete (result as { version?: string }).version;
      result.contentAvailable = false;
    }
    if (result.movedFiles) {
      result.movedFiles = result.movedFiles.filter((file) =>
        covers(file.oldPath) && covers(file.newPath)
      );
    }
  }
  if (
    clone.error &&
    ![
      "plugin_generation_revoked",
      "plugin_permission_denied",
      "plugin_cancelled",
      "plugin_guard_failed",
      "operation_conflict",
      "receipt_unavailable",
    ].includes(clone.error.code)
  ) {
    clone.error.detail =
      "Plugin action failed; unauthorized effect details are withheld.";
  }
  return clone;
}

/** Promise-chain mutex. Never holds across awaits the caller didn't choose. */
export class AsyncLock {
  #tail: Promise<void> = Promise.resolve();
  run<T>(task: () => Promise<T> | T): Promise<T> {
    const result = this.#tail.then(task);
    this.#tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }
  settle(): Promise<void> {
    return this.#tail;
  }
}

export type PluginInvalidationDomain = "catalog" | "settings" | "drivers";
export interface PluginServiceEligibility {
  operational: AuthorityCallback<boolean>;
  writable: AuthorityCallback<boolean>;
}
export class PluginLifecycle {
  #retired = false;
  /** Monotonic access-policy epoch. Setup/reset/access-mode changes bump it
   * BEFORE old-generation authority is revoked; captured epochs then fail
   * the commit gate. */
  #epoch = 0;
  /** Short policy/data-commit gate. Kept separate from the note-operation
   * serialization boundary so a pre-hook's private-data write cannot
   * deadlock against an operation waiting for guards. */
  readonly gate = new AsyncLock();
  /** Managed write signatures: index scans must not double-report host
   * operations as external observations. Value: post-commit mtime (s) for
   * writes, or {deletedAt} epoch-ms for removals. */
  readonly managedWrites = new Map<string, number | { deletedAt: number }>();
  #factObserver:
    | ((fact: OperationFact, viewer?: ViewerAuthority) => void)
    | null = null;
  #syncObserver:
    | ((fact: OperationFact, viewer?: ViewerAuthority) => void)
    | null = null;
  readonly #viewers = new WeakMap<OperationFact, ViewerAuthority>();
  bindViewer(fact: OperationFact, viewer?: ViewerAuthority): OperationFact {
    if (viewer) this.#viewers.set(fact, viewer);
    return fact;
  }
  viewerForFact(fact: OperationFact): ViewerAuthority | undefined {
    return this.#viewers.get(fact);
  }
  readonly #invalidateListeners = new Set<
    (domain: PluginInvalidationDomain) => void
  >();

  /** Catalog/settings-revision/status invalidation stream subscribers.
   * Listeners are removed on disconnect/shutdown by their owners. The domain
   * lets reader streams omit administrative settings/driver invalidations. */
  subscribeInvalidation(
    listener: (domain: PluginInvalidationDomain) => void,
  ): () => void {
    this.#invalidateListeners.add(listener);
    return () => this.#invalidateListeners.delete(listener);
  }
  notifyInvalidation(domain: PluginInvalidationDomain): void {
    for (const listener of [...this.#invalidateListeners]) {
      try {
        listener(domain);
      } catch { /* a dead listener must not mute the others */ }
    }
  }

  /** Instance service eligibility never depends on a browser's vault access. */
  constructor(
    private readonly config: GlobalConfig,
    private readonly serviceEligibility: PluginServiceEligibility,
    private readonly admission: () => boolean = () => true,
  ) {}

  retire(): void {
    if (this.#retired) return;
    this.#retired = true;
    this.bumpEpoch();
    this.#invalidateListeners.clear();
    this.#policyListeners.clear();
    this.#factObserver = this.#syncObserver = null;
  }

  assertServiceEligibility(eligibility: PluginServiceEligibility): void {
    if (this.serviceEligibility !== eligibility) {
      throw new TypeError(
        "Plugin lifecycle belongs to another identity owner.",
      );
    }
  }

  get epoch(): number {
    return this.#epoch;
  }
  /** Bumped by every access-policy change, after the new policy is in the
   * config (first-run setup, access settings); policy listeners then see
   * the new policy. */
  bumpEpoch(): number {
    const epoch = ++this.#epoch;
    for (const listener of [...this.#policyListeners]) {
      try {
        listener();
      } catch { /* a failing listener must not fail the policy change */ }
    }
    return epoch;
  }
  readonly #policyListeners = new Set<() => void>();
  /** Called after each access-policy change (bumpEpoch). */
  onPolicyChange(listener: () => void): () => void {
    this.#policyListeners.add(listener);
    return () => this.#policyListeners.delete(listener);
  }
  operational(context?: AuthorityReadContext): boolean {
    if (this.#retired || !this.admission()) return false;
    const service = this.serviceEligibility;
    // Authority evaluation forwards its issued context. Ordinary/background
    // queries open their own scope and cannot inherit native custody.
    return context
      ? service.operational(context)
      : readAuthorityState((ordinary) => service.operational(ordinary));
  }
  writable(): boolean {
    const service = this.serviceEligibility;
    return readAuthorityState((context) =>
      this.operational(context) && service.writable(context)
    );
  }

  onFact(
    observer: (fact: OperationFact, viewer?: ViewerAuthority) => void,
  ): void {
    this.#factObserver = observer;
  }
  onSync(
    observer: (fact: OperationFact, viewer?: ViewerAuthority) => void,
  ): void {
    this.#syncObserver = observer;
  }
  /** API and external commits publish independent host facts. A plugin action
   * descended from a viewer cannot drop that viewer by publishing a fact. */
  #observerViewer(fact: OperationFact): ViewerAuthority | undefined {
    return fact.origin === "plugin" ? this.viewerForFact(fact) : undefined;
  }
  observe(fact: OperationFact): void {
    try {
      this.#factObserver?.(fact, this.#observerViewer(fact));
    } catch {
      // Observer admission failure is recorded by the runtime, never thrown
      // back into a completed host operation.
    }
  }
  syncCompleted(fact: OperationFact): void {
    try {
      this.#syncObserver?.(fact, this.#observerViewer(fact));
    } catch { /* same admission contract */ }
  }

  /** Record a host-managed write so the next index scan does not emit a
   * duplicate external observation for it. */
  recordManaged(filename: string, mtime: number): void {
    this.managedWrites.set(filename, mtime);
  }
  recordManagedDelete(filename: string): void {
    this.managedWrites.set(filename, { deletedAt: Date.now() });
  }
  /** Consume a managed signature for a scan observation. Returns true when
   * the scan's observation corresponds to a recorded host operation. */
  consumeManaged(filename: string, fsMtime: number): boolean {
    const signature = this.managedWrites.get(filename);
    if (signature === undefined) return false;
    if (typeof signature === "number") {
      if (signature === fsMtime) {
        this.managedWrites.delete(filename);
        return true;
      }
      // Newer external write since our managed commit — report it.
      this.managedWrites.delete(filename);
      return false;
    }
    this.managedWrites.delete(filename);
    // A file recreated after a managed delete is a genuine external create.
    return fsMtime * 1000 <= signature.deletedAt;
  }

  /** Strip snapshot contents a plugin's read grants do not cover. The
   * reserved state root is never disclosed through facts, even when a broad
   * legacy `vault` grant covers its ancestor. */
  applyReadGrants(
    manifest: PluginManifest,
    fact: OperationFact,
    statePath: string | ReservedRoots = this.config.statePath,
    foreignVaultRoots?: ForeignVaultRoots,
  ): OperationFact {
    const clone = structuredClone(fact);
    const covers = (target: string) =>
      readGrantCovers(
        manifest,
        this.config.notesPath,
        statePath,
        target,
        foreignVaultRoots,
      );
    for (const key of ["before", "proposed", "after"] as const) {
      const snapshot = clone[key];
      if (!snapshot) continue;
      if (!covers(snapshot.path + ".md")) {
        snapshot.content = undefined;
        snapshot.contentAvailable = false;
      }
    }
    if (clone.changedPaths) {
      clone.changedPaths = clone.changedPaths.filter((target) =>
        covers(target + ".md")
      );
    }
    if (clone.metadata) {
      clone.metadata = projectMetadata(clone.metadata, covers);
    }
    return clone;
  }
}
function projectMetadata(
  value: import("./contracts.ts").JsonValues,
  covers: (target: string) => boolean,
): import("./contracts.ts").JsonValues {
  const result: import("./contracts.ts").JsonValues = {};
  for (const [key, item] of Object.entries(value)) {
    if (Array.isArray(item)) {
      result[key] = item.filter((entry) => {
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
          return true;
        }
        const paths = Object.entries(entry).filter(([name, candidate]) =>
          /path|source|destination/i.test(name) && typeof candidate === "string"
        ).map(([, candidate]) => candidate as string);
        return paths.every(covers);
      });
    } else if (
      typeof item === "string" && /path|source|destination/i.test(key)
    ) {
      if (covers(item)) result[key] = item;
    } else result[key] = item;
  }
  return result;
}

/** Resolve a plugin facade target: relative paths resolve against the vault;
 * absolute paths are taken as stated; parent/target realpath containment is
 * enforced against the declared grants. Returns the resolved absolute path. */
export function resolveGrantedPath(
  vaultPath: string,
  target: string,
  grants: string[],
  foreignVaultRoots?: ForeignVaultRoots,
): string {
  const binding = resolveGrantBinding(
    vaultPath,
    target,
    grants,
    undefined,
    foreignVaultRoots,
  );
  requireMatchingGrant(binding);
  return binding.resolved;
}

function resolveGrantBinding(
  vaultPath: string,
  target: string,
  grants: string[],
  reserved?: ReservedRoots,
  foreignVaultRoots?: ForeignVaultRoots,
) {
  if (!target || target.includes("\0")) {
    throw new Error("invalid file path");
  }
  const vaultRoot = realpathLoose(vaultPath);
  const candidate = path.isAbsolute(target)
    ? target
    : path.join(vaultRoot, target);
  const resolved = realpathLoose(candidate);
  const foreign = foreignVaultRoots?.() ?? [];
  if (
    isForeignVaultTarget(vaultRoot, foreign, candidate, undefined, resolved)
  ) {
    throw new Error("path is outside the plugin's declared grants");
  }
  const matching = grants.flatMap((grant) => {
    const configured = grant === "vault"
      ? path.resolve(vaultPath)
      : path.resolve(vaultRoot, grant);
    if (reserved?.isReservedName(path.basename(configured))) return [];
    const canonical = grant === "vault" ? vaultRoot : realpathLoose(configured);
    if (reserved?.isReservedGrantRoot(configured, canonical)) return [];
    if (
      !isSubpath(canonical, resolved) ||
      isForeignVaultTarget(vaultRoot, foreign, configured, undefined, canonical)
    ) return [];
    return [{ configured, canonical }];
  });
  return { resolved, vaultRoot, matching };
}

function requireMatchingGrant(
  binding: ReturnType<typeof resolveGrantBinding>,
): void {
  if (!binding.matching.length) {
    throw new Error("path is outside the plugin's declared grants");
  }
}

function resolveMediatedGrant(
  vaultPath: string,
  target: string,
  grants: string[],
  statePath: string | ReservedRoots,
  foreignVaultRoots?: ForeignVaultRoots,
  reservedMessage = "reserved state",
) {
  const reserved = asReservedRoots(statePath);
  const binding = resolveGrantBinding(
    vaultPath,
    target,
    grants,
    reserved,
    foreignVaultRoots,
  );
  const { resolved, vaultRoot, matching } = binding;
  // The broadest usable match defines the external namespace regardless of grant order.
  const below = isSubpath(vaultRoot, resolved)
    ? vaultRoot
    : matching.reduce<string | undefined>((broadest, { canonical }) =>
      broadest === undefined || canonical.length < broadest.length
        ? canonical
        : broadest, undefined);
  if (
    hasReservedRequestedSegment(target, [
      vaultPath,
      vaultRoot,
      ...matching.flatMap((
        { configured, canonical },
      ) => [configured, canonical]),
    ]) ||
    matching.some(({ canonical }) => hasReservedSegment(resolved, canonical)) ||
    reservedStatePath(reserved, resolved, below)
  ) throw new Error(reservedMessage);
  requireMatchingGrant(binding);
  return binding;
}

/** The reserved state root (config, plugin data, another plugin's data) is
 * withheld from mediated facades even under a broad legacy vault grant. */
export function readGrantCovers(
  manifest: PluginManifest,
  vaultPath: string,
  statePath: string | ReservedRoots,
  vaultRelativeOrAbsolute: string,
  foreignVaultRoots?: ForeignVaultRoots,
): boolean {
  return resolveReadGrant(
    manifest,
    vaultPath,
    statePath,
    vaultRelativeOrAbsolute,
    foreignVaultRoots,
  ) !== null;
}

/** Return the checked path so I/O uses the same observation as the grant. */
export function resolveReadGrant(
  manifest: PluginManifest,
  vaultPath: string,
  statePath: string | ReservedRoots,
  target: string,
  foreignVaultRoots?: ForeignVaultRoots,
): string | null {
  try {
    return resolveMediatedGrant(
      vaultPath,
      target,
      manifest.capabilities.read,
      statePath,
      foreignVaultRoots,
    ).resolved;
  } catch {
    return null;
  }
}

/** Canonical host state exclusion shared by mediated reads, independent of raw grants. */
export function reservedStatePath(
  statePath: string | ReservedRoots,
  absoluteTarget: string,
  below?: string,
): boolean {
  return asReservedRoots(statePath).isReservedAbsolute(
    absoluteTarget,
    undefined,
    below,
  );
}

export type WriteTarget =
  | { kind: "note"; notePath: string; absolutePath: string }
  | { kind: "file"; absolutePath: string; requestedPath?: string };

/** Classify a plugin write target by canonical root ownership, not just
 * extension: addressable markdown inside this vault routes through note
 * create/save; granted external paths are plain guarded file-writes and
 * never enter the vault index. Reserved state is never writable here. */
export function classifyWriteTarget(
  manifest: PluginManifest,
  vaultPath: string,
  statePath: string | ReservedRoots,
  target: string,
  foreignVaultRoots?: ForeignVaultRoots,
): WriteTarget {
  const { vaultRoot, resolved } = resolveMediatedGrant(
    vaultPath,
    target,
    manifest.capabilities.write,
    statePath,
    foreignVaultRoots,
    "reserved host/plugin state is writable only through its owned data/settings service",
  );
  if (isSubpath(vaultRoot, resolved)) {
    assertNoVaultGrantSymlinks(vaultPath, vaultRoot, target, resolved);
    if (resolved.endsWith(".md")) {
      const rel = path.relative(vaultRoot, resolved).replace(/\\/g, "/");
      const notePath = rel.slice(0, -".md".length);
      // Invalid/reserved in-vault markdown paths are rejected, never
      // downgraded to an unguarded file write.
      const segments = notePath.split("/");
      if (
        segments[0] === "_" ||
        segments.some((s) => !s || s === "." || s === ".." || s.startsWith("."))
      ) {
        throw new Error("invalid in-vault markdown path");
      }
      return { kind: "note", notePath, absolutePath: resolved };
    }
    return { kind: "file", absolutePath: resolved, requestedPath: target };
  }
  return { kind: "file", absolutePath: resolved, requestedPath: target };
}

function realpathLoose(p: string): string {
  try {
    return Deno.realPathSync(p);
  } catch {
    const parent = path.dirname(p);
    if (parent === p) return p;
    return path.join(realpathLoose(parent), path.basename(p));
  }
}

function isSubpath(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}
