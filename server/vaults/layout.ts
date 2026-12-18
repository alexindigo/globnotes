// SPDX-License-Identifier: LGPL-3.0-only
import * as path from "@std/path";
import {
  capturePathBinding,
  ConfigBindingError,
} from "../config/file_store.ts";
import { within } from "../hub/paths.ts";
import {
  type DirectoryIdentity,
  ReservedRoots,
} from "../hub/reserved_roots.ts";

export class VaultRootError extends Error {
  constructor() {
    super("Conflicting or changed vault filesystem roots.");
  }
}

export interface RootBinding {
  readonly configured: string;
  readonly canonical: string;
}

export interface VaultRootEntry {
  readonly id: string;
  readonly notes: RootBinding;
  readonly metadata: RootBinding;
  readonly state?: "active" | "inactive";
}

type PathBinding = ReturnType<typeof capturePathBinding>;
type RootIdentity = PathBinding["nodes"][number]["identity"];

function unavailable(error: unknown): boolean {
  return error instanceof Deno.errors.NotFound ||
    error instanceof Deno.errors.PermissionDenied;
}

export function isReadableDirectory(directory: string): boolean {
  const resolved = path.resolve(directory);
  try {
    // Inspecting the directory entry alone does not require search permission.
    if (!Deno.statSync(`${resolved}/.`).isDirectory) return false;
    Deno.openSync(resolved, { read: true }).close();
    return true;
  } catch (error) {
    if (unavailable(error) || error instanceof Deno.errors.NotADirectory) {
      return false;
    }
    throw error;
  }
}

function directoryIdentity(binding: PathBinding | null): RootIdentity {
  if (!binding || binding.crossedMissing) return null;
  return binding.nodes.find((node) => node.location === binding.target)
    ?.identity ?? null;
}

export function matchingDirectory(
  left: RootIdentity,
  right: RootIdentity,
): boolean {
  return left?.kind === "directory" && right?.kind === "directory" &&
    left.ino !== null && left.ino === right.ino && left.dev !== null &&
    left.dev === right.dev;
}

export function observeRoot(configured: string, inactive = false) {
  configured = path.resolve(configured);
  let binding: PathBinding;
  try {
    binding = capturePathBinding(configured, "directory");
  } catch (error) {
    if (
      !unavailable(error) && !(inactive && error instanceof ConfigBindingError)
    ) {
      throw error;
    }
    return {
      configured,
      canonical: configured,
      readable: false,
      binding: null,
      identity: null,
    };
  }
  const canonical = binding.target;
  const identity = directoryIdentity(binding);
  const readable = identity !== null && isReadableDirectory(canonical);
  return { configured, canonical, readable, binding, identity };
}

type Observation = ReturnType<typeof observeRoot>;
type Route = { at: string; binding?: PathBinding | null };
type LayoutEntry = VaultRootEntry & {
  readonly notesWitness?: Observation;
  readonly metadataWitness?: Observation;
};
type Witness = Observation & { savedCanonical: string; inactive: boolean };
type Member = { id: string; notes: Witness; metadata: Witness };

/** Lexical spellings reserve missing paths; only an on-route ancestor can
 * anchor a suffix by physical identity. */
function relativeRoute(
  root: Route,
  target: Route,
  same: boolean,
): string | null {
  if (same ? root.at === target.at : within(root.at, target.at)) {
    return path.relative(root.at, target.at);
  }
  const identity = directoryIdentity(root.binding ?? null);
  const anchor = target.binding?.nodes.find((node) =>
    (same ? node.location === target.at : within(node.location, target.at)) &&
    matchingDirectory(identity, node.identity)
  );
  return anchor ? path.relative(anchor.location, target.at) : null;
}

export function directoryRelative(
  root: string,
  target: string,
  same = false,
): string | null {
  const a = path.resolve(root), b = path.resolve(target);
  const lexical = relativeRoute({ at: a }, { at: b }, same);
  if (lexical !== null) return lexical;
  const from = capturePathBinding(a, "either");
  const to = capturePathBinding(b, "either");
  return relativeRoute({ at: from.target, binding: from }, {
    at: to.target,
    binding: to,
  }, same);
}

export function containsDirectoryPath(root: string, target: string): boolean {
  const source = path.resolve(root);
  let protectedPath = path.resolve(target);
  if (within(source, protectedPath)) return true;

  const from = capturePathBinding(source, "either");
  const fromRoute = { at: from.target, binding: from };
  // A reservation survives an inaccessible leaf. Compare its nearest
  // observable ancestor so a physical alias of that subtree is still guarded.
  while (true) {
    try {
      const to = capturePathBinding(protectedPath, "either");
      return contains(fromRoute, { at: to.target, binding: to });
    } catch (error) {
      if (!unavailable(error) && !(error instanceof ConfigBindingError)) {
        throw error;
      }
      const parent = path.dirname(protectedPath);
      if (parent === protectedPath) return false;
      protectedPath = parent;
    }
  }
}

export function matchesObservedRoot(
  saved: string,
  observed: Observation,
): boolean {
  if (!observed.binding) return false;
  try {
    const binding = capturePathBinding(saved, "directory", {
      followLinks: false,
    });
    return observed.identity
      ? matchingDirectory(directoryIdentity(binding), observed.identity)
      : saved === observed.canonical;
  } catch (error) {
    if (error instanceof ConfigBindingError || unavailable(error)) return false;
    throw error;
  }
}

function witness(
  current: Observation,
  saved = current.canonical,
  inactive = false,
): Witness {
  if (!inactive && current.binding && !matchesObservedRoot(saved, current)) {
    throw new VaultRootError();
  }
  return { ...current, savedCanonical: saved, inactive };
}

function routes(root: Witness): Route[] {
  return [
    { at: root.configured },
    { at: root.savedCanonical },
    { at: root.canonical, binding: root.binding },
  ];
}

const contains = (root: Route, target: Route) =>
  relativeRoute(root, target, false) !== null;
const sameRoute = (root: Route, target: Route) =>
  relativeRoute(root, target, true) !== null;
const overlaps = (a: Route, b: Route) => contains(a, b) || contains(b, a);
const intersects = (a: Witness, b: Witness, check = overlaps) =>
  routes(a).some((left) => routes(b).some((right) => check(left, right)));

function stateIdentity(root: Witness): DirectoryIdentity[] {
  const canonical = root.binding ? root.canonical : root.savedCanonical;
  const reserved = {
    configured: root.configured,
    canonical,
    dev: root.identity?.dev ?? null,
    ino: root.identity?.ino ?? null,
  };
  if (
    root.savedCanonical === canonical || root.savedCanonical === root.configured
  ) {
    return [reserved];
  }
  return [reserved, {
    configured: root.savedCanonical,
    canonical: root.savedCanonical,
    dev: null,
    ino: null,
  }];
}

export class VaultLayout {
  readonly #metadataBase: Witness | null;
  readonly #members: readonly Member[];
  readonly #metadata: readonly { root: Witness; owner: Witness | null }[];

  constructor(
    readonly revision: number,
    instance: string,
    metadataBase: string | null,
    roots: readonly LayoutEntry[],
  ) {
    this.#metadataBase = metadataBase === null
      ? null
      : witness(observeRoot(metadataBase));
    this.#members = roots.map((entry) => {
      const inactive = entry.state === "inactive";
      const notes = entry.notesWitness ??
        observeRoot(entry.notes.configured, inactive);
      const metadata = entry.metadataWitness ??
        observeRoot(entry.metadata.configured, inactive);
      return {
        id: entry.id,
        notes: witness(notes, entry.notes.canonical, inactive),
        metadata: witness(metadata, entry.metadata.canonical, inactive),
      };
    });
    this.#metadata = [
      { root: witness(observeRoot(instance)), owner: null },
      ...this.#members.map(({ notes, metadata }) => ({
        root: metadata,
        owner: notes,
      })),
    ];
    this.#validate();
  }

  #validate(): void {
    const base = this.#metadataBase, metadata = this.#metadata;
    const active = this.#members.filter(({ notes }) => !notes.inactive);
    for (const [i, { notes }] of active.entries()) {
      if (
        active.slice(i + 1).some((member) =>
          intersects(notes, member.notes, sameRoute)
        )
      ) {
        throw new VaultRootError();
      }
    }
    if (base && this.#members.some(({ notes }) => intersects(base, notes))) {
      throw new VaultRootError();
    }
    for (const [i, { root, owner }] of metadata.entries()) {
      if (metadata.slice(i + 1).some((other) => intersects(root, other.root))) {
        throw new VaultRootError();
      }
      // A default metadata entry must not redirect outside its own vault,
      // even if the redirected location would otherwise be disjoint.
      if (
        !base && owner && root.binding && owner.binding &&
        root.configured === path.join(owner.configured, ".globnotes") &&
        root.canonical !== path.join(owner.canonical, ".globnotes")
      ) throw new VaultRootError();
      for (const { notes } of this.#members) {
        const forbidden = intersects(notes, root, (at, state) => {
          if (!overlaps(at, state)) return false;
          const inTree = !base && owner && !sameRoute(at, state) &&
            path.basename(state.at) === ".globnotes" &&
            routes(owner).some((own) =>
              contains(at, own) && own.at === path.dirname(state.at)
            );
          return !inTree;
        });
        if (forbidden) throw new VaultRootError();
      }
    }
  }

  assertUnchanged(): void {
    for (
      const { savedCanonical: _, inactive, ...observed } of [
        ...(this.#metadataBase ? [this.#metadataBase] : []),
        ...this.#metadata.map(({ root }) => root),
        ...this.#members.map(({ notes }) => notes),
      ]
    ) {
      if (
        JSON.stringify(observed) !==
          JSON.stringify(observeRoot(observed.configured, inactive))
      ) {
        throw new VaultRootError();
      }
    }
  }

  reservedRoots(): ReservedRoots {
    return new ReservedRoots({
      stateRoots: this.#metadata.flatMap(({ root }) => stateIdentity(root)),
      metadataBase: this.#metadataBase
        ? stateIdentity(this.#metadataBase)[0]
        : undefined,
    });
  }

  foreignVaultRootsFor(vaultId: string): readonly DirectoryIdentity[] {
    return this.#members.flatMap(({ id, notes }) =>
      id === vaultId ? [] : stateIdentity(notes)
    );
  }

  protectedRootsFor(vaultId: string): readonly string[] {
    const reserved = [
      this.#metadata[0].root,
      ...(this.#metadataBase ? [this.#metadataBase] : []),
      ...this.#members.flatMap(({ id, notes, metadata }) =>
        id === vaultId || notes.inactive ? [metadata] : [notes, metadata]
      ),
    ];
    return Object.freeze([
      ...new Set(reserved.flatMap((root) => routes(root).map(({ at }) => at))),
    ]);
  }
}
