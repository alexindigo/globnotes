// SPDX-License-Identifier: LGPL-3.0-only
import * as path from "@std/path";
import { within } from "./paths.ts";

type FileIdentity = { dev: number | null; ino: number | null };
type ObservedNode = FileIdentity & { path: string };
export type DirectoryIdentity = FileIdentity & {
  configured: string;
  canonical: string;
};

export function isReservedSegment(segment: string): boolean {
  return /^\.globnotes$/iu.test(segment.normalize("NFC"));
}

export function hasReservedSegment(pathValue: string, below?: string): boolean {
  if (below && path.isAbsolute(pathValue)) {
    const boundary = path.resolve(below);
    const prefix = boundary.endsWith(path.SEPARATOR)
      ? boundary
      : boundary + path.SEPARATOR;
    if (pathValue.startsWith(prefix)) {
      pathValue = pathValue.slice(prefix.length);
    } else {
      if (!within(boundary, pathValue)) return false;
      pathValue = path.relative(boundary, pathValue);
    }
  }
  return pathValue.split(/[/\\]/).some(isReservedSegment);
}

/** Tracked paths use POSIX separators; a backslash is part of the filename. */
export function hasReservedTrackedSegment(relative: string): boolean {
  return relative.split("/").some(isReservedSegment);
}

/** Strip trusted namespace prefixes only when the requested route uses one. */
export function hasReservedRequestedSegment(
  target: string,
  namespaces: readonly string[],
): boolean {
  const containing = path.isAbsolute(target)
    ? namespaces.filter((root) => within(root, target))
    : [];
  return containing.length
    ? containing.some((root) => hasReservedSegment(target, root))
    : hasReservedSegment(target);
}

function missingRoute(error: unknown): boolean {
  return error instanceof Deno.errors.NotFound ||
    error instanceof Deno.errors.NotADirectory;
}

/** Resolve the deepest existing ancestor, retaining the spelling of missing names. */
function realpathLoose(absolute: string): string {
  try {
    return Deno.realPathSync(absolute);
  } catch (error) {
    const parent = path.dirname(absolute);
    if (!missingRoute(error) || parent === absolute) {
      throw error;
    }
    return path.join(realpathLoose(parent), path.basename(absolute));
  }
}

export function captureDirectoryIdentity(dirPath: string): DirectoryIdentity {
  const configured = path.resolve(dirPath);
  const canonical = realpathLoose(configured);
  try {
    const info = Deno.statSync(canonical);
    if (info.isDirectory) {
      return { configured, canonical, dev: info.dev ?? null, ino: info.ino };
    }
  } catch (error) {
    if (!missingRoute(error)) throw error;
  }
  return { configured, canonical, dev: null, ino: null };
}

export function matchesDirectoryIdentity(
  info: FileIdentity,
  identity: DirectoryIdentity,
): boolean {
  return identity.dev !== null && identity.ino !== null &&
    info.dev === identity.dev && info.ino === identity.ino;
}

/** Foreign notes roots are independent of reserved metadata. Callers with a
 * resolved binding can supply both canonical paths and its node observations. */
export function isForeignVaultTarget(
  ownNotesRoot: string,
  foreignVaultRoots: readonly DirectoryIdentity[],
  absoluteTarget: string,
  observedNodes?: readonly ObservedNode[],
  canonicalTarget?: string,
): boolean {
  if (!foreignVaultRoots.length) return false;
  const absolute = path.resolve(absoluteTarget);
  const target = canonicalTarget ?? realpathLoose(absolute);
  const own = canonicalTarget === undefined
    ? realpathLoose(path.resolve(ownNotesRoot))
    : ownNotesRoot;
  if (within(own, target)) return false;
  if (
    foreignVaultRoots.some((root) =>
      within(root.canonical, target) || within(root.configured, absolute)
    )
  ) return true;
  const matches = (node: FileIdentity) =>
    foreignVaultRoots.some((root) => matchesDirectoryIdentity(node, root));
  if (observedNodes) {
    return observedNodes.some((node) =>
      matches(node) ||
      foreignVaultRoots.some((root) =>
        within(root.configured, node.path) || within(root.canonical, node.path)
      )
    );
  }
  for (let current = target;; current = path.dirname(current)) {
    try {
      if (matches(Deno.lstatSync(current))) return true;
    } catch (error) {
      if (!missingRoute(error)) throw error;
    }
    if (current === path.dirname(current)) return false;
  }
}

type ReservedDirectory = DirectoryIdentity & { readonly refreshOnUse: boolean };

export class ReservedRoots {
  readonly #roots = new Map<string, ReservedDirectory>();

  constructor(options: {
    stateRoots: readonly (string | DirectoryIdentity)[];
    metadataBase?: string | DirectoryIdentity;
  }) {
    for (const root of [...options.stateRoots, options.metadataBase]) {
      if (!root) continue;
      const configured = path.resolve(
        typeof root === "string" ? root : root.configured,
      );
      if (this.#roots.has(configured)) continue;
      this.#roots.set(
        configured,
        typeof root === "string"
          ? { ...captureDirectoryIdentity(configured), refreshOnUse: true }
          : {
            ...root,
            configured,
            canonical: path.resolve(root.canonical),
            refreshOnUse: false,
          },
      );
    }
  }

  static fromStatePath(statePath: string): ReservedRoots {
    return new ReservedRoots({ stateRoots: [statePath] });
  }

  get statePath(): string {
    return this.#roots.keys().next().value ?? "";
  }

  withAdditional(dirPath: string): ReservedRoots {
    const configured = path.resolve(dirPath);
    if (
      [...this.#roots.values()].some((root) =>
        root.configured === configured || root.canonical === configured
      )
    ) return this;
    const combined = new ReservedRoots({ stateRoots: [] });
    for (const [name, root] of this.#roots) combined.#roots.set(name, root);
    combined.#roots.set(configured, {
      ...captureDirectoryIdentity(configured),
      refreshOnUse: true,
    });
    return combined;
  }

  isReservedName(segment: string): boolean {
    return isReservedSegment(segment);
  }

  /** Bind roots created after configuration; a captured identity survives a move. */
  refreshIdentities(): void {
    for (const root of this.#roots.values()) {
      // A supplied observation is refreshed by its owner, after layout validation.
      if (!root.refreshOnUse || (root.dev !== null && root.ino !== null)) {
        continue;
      }
      try {
        const current = captureDirectoryIdentity(root.configured);
        if (current.dev !== null && current.ino !== null) {
          Object.assign(root, current);
        }
      } catch (error) {
        if (
          !missingRoute(error) &&
          !(error instanceof Deno.errors.PermissionDenied)
        ) {
          throw error;
        }
      }
    }
  }

  matchesIdentity(info: FileIdentity): boolean {
    this.refreshIdentities();
    return [...this.#roots.values()].some((root) =>
      matchesDirectoryIdentity(info, root)
    );
  }

  containsCanonical(absoluteTarget: string): boolean {
    const absolute = path.resolve(absoluteTarget);
    const roots = [...this.#roots.values()];
    if (!roots.length) return false;
    let matches = roots.some((root) => within(root.configured, absolute));
    if (!matches) {
      const canonical = realpathLoose(absolute);
      matches = roots.some((root) => within(root.canonical, canonical));
    }
    if (matches) this.refreshIdentities();
    return matches;
  }

  isReservedRelative(vaultRoot: string, relative: string): boolean {
    return hasReservedSegment(relative) ||
      this.#isRecordedRelative(vaultRoot, relative);
  }

  isReservedTrackedRelative(vaultRoot: string, relative: string): boolean {
    return hasReservedTrackedSegment(relative) ||
      this.#isRecordedRelative(vaultRoot, relative);
  }

  #isRecordedRelative(vaultRoot: string, relative: string): boolean {
    const absolute = path.join(vaultRoot, relative);
    return this.containsCanonical(absolute) ||
      this.#matchesRoute(vaultRoot, path.relative(vaultRoot, absolute));
  }

  /** Check a content path after the caller's existing vault containment check. */
  isReservedVaultPath(vaultRoot: string, target: string): boolean {
    const root = Deno.realPathSync(vaultRoot);
    return this.isReservedRelative(root, path.relative(root, target)) ||
      this.isReservedAbsolute(target, undefined, root);
  }

  isReservedGrantRoot(
    configured: string,
    canonical: string,
    observedNodes?: readonly ObservedNode[],
  ): boolean {
    return isReservedSegment(path.basename(configured)) ||
      isReservedSegment(path.basename(canonical)) ||
      this.containsCanonical(configured) ||
      this.isReservedAbsolute(canonical, observedNodes, canonical);
  }

  isReservedAbsolute(
    absoluteTarget: string,
    observedNodes?: readonly ObservedNode[],
    below?: string,
  ): boolean {
    if (
      hasReservedSegment(absoluteTarget, below) ||
      this.containsCanonical(absoluteTarget)
    ) {
      return true;
    }
    if (observedNodes) {
      return observedNodes.some((node) =>
        hasReservedSegment(node.path, below) || this.matchesIdentity(node) ||
        this.containsCanonical(node.path)
      );
    }
    const absolute = path.resolve(absoluteTarget);
    if (this.#matchesAbsoluteRoute(absolute)) return true;
    const canonical = realpathLoose(absolute);
    return canonical !== absolute &&
      (hasReservedSegment(canonical, below) ||
        this.#matchesAbsoluteRoute(canonical));
  }

  #matchesAbsoluteRoute(absolute: string): boolean {
    const root = path.parse(absolute).root;
    return this.#matchesRoute(root, path.relative(root, absolute));
  }

  #matchesRoute(root: string, relative: string): boolean {
    let current = root;
    try {
      if (this.matchesIdentity(Deno.lstatSync(current))) return true;
      for (const component of relative.split(path.SEPARATOR).filter(Boolean)) {
        current = path.join(current, component);
        if (this.matchesIdentity(Deno.lstatSync(current))) return true;
      }
    } catch (error) {
      if (!missingRoute(error)) throw error;
    }
    return false;
  }

  containsReservedDescendant(directoryPath: string): boolean {
    const directory = path.resolve(directoryPath);
    try {
      const canonical = realpathLoose(directory);
      for (const root of this.#roots.values()) {
        if (
          within(directory, root.configured) ||
          within(canonical, root.canonical)
        ) {
          return true;
        }
      }
      for (const entry of Deno.readDirSync(directory)) {
        if (this.isReservedName(entry.name)) return true;
        if (!entry.isDirectory || entry.isSymlink) continue;
        const child = path.join(directory, entry.name);
        const info = Deno.lstatSync(child);
        if (info.isSymlink) continue;
        if (
          this.matchesIdentity(info) || this.containsReservedDescendant(child)
        ) {
          return true;
        }
      }
      return false;
    } catch (error) {
      if (
        error instanceof Deno.errors.NotFound ||
        error instanceof Deno.errors.PermissionDenied
      ) return true;
      throw error;
    }
  }
}

export function asReservedRoots(value: string | ReservedRoots): ReservedRoots {
  return typeof value === "string" ? ReservedRoots.fromStatePath(value) : value;
}
