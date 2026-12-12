// SPDX-License-Identifier: LGPL-3.0-only
import * as path from "@std/path";
import {
  capturePathBinding,
  ConfigBindingError,
} from "../config/file_store.ts";
import { within } from "../hub/paths.ts";

export class VaultRootError extends Error {
  constructor() {
    super("Vault path is outside its current ownership boundary.");
  }
}

export class VaultInspectionError extends Error {
  constructor() {
    super("Vault path ownership could not be inspected.");
  }
}

export type PathOwnership =
  | { readonly ownershipStatus: "owned"; readonly path: string }
  | { readonly ownershipStatus: "denied" }
  | { readonly ownershipStatus: "unknown" };

export function ownedPath(path: string): PathOwnership {
  return { ownershipStatus: "owned", path };
}
export const deniedPath = Object.freeze({ ownershipStatus: "denied" } as const);
export const unknownPath = Object.freeze(
  { ownershipStatus: "unknown" } as const,
);

export function matchOwnership<T>(result: PathOwnership, branches: {
  owned(path: string): T;
  denied(): T;
  unknown(): T;
}): T {
  switch (result.ownershipStatus) {
    case "owned":
      return branches.owned(result.path);
    case "denied":
      return branches.denied();
    case "unknown":
      return branches.unknown();
  }
}

export function failInspection(): never {
  throw new VaultInspectionError();
}

/** Both members must be inspected before publishing a compound change. */
export function combineOwnership(
  left: PathOwnership,
  right: PathOwnership,
): PathOwnership {
  if (
    left.ownershipStatus === "unknown" || right.ownershipStatus === "unknown"
  ) return unknownPath;
  return left.ownershipStatus === "denied" ? left : right;
}

export function requireOwnedPath(
  result: PathOwnership,
  denied = (): never => {
    throw new VaultRootError();
  },
): string {
  return matchOwnership(result, {
    owned: (path) => path,
    denied,
    unknown: failInspection,
  });
}

export interface RootBinding {
  readonly configured: string;
  readonly canonical: string;
}

export function observeRoot(configured: string) {
  configured = path.resolve(configured);
  try {
    const binding = capturePathBinding(configured, "directory");
    const canonical = binding.target;
    const identity = binding.crossedMissing
      ? null
      : binding.nodes.find((node) => node.location === canonical)?.identity ??
        null;
    let readable = false;
    if (identity) {
      try {
        Deno.statSync(`${canonical}/.`);
        Deno.openSync(canonical, { read: true }).close();
        readable = true;
      } catch (error) {
        if (!(error instanceof Deno.errors.PermissionDenied)) throw error;
      }
    }
    return { configured, canonical, binding, identity, readable } as const;
  } catch (error) {
    if (!(error instanceof Deno.errors.PermissionDenied)) throw error;
    // No accessible target can be proved beyond this spelling. Keep the last
    // canonical reservation too, when reopening a persisted registration.
    return {
      configured,
      canonical: configured,
      binding: null,
      identity: null,
      readable: false,
    } as const;
  }
}
type Observation = ReturnType<typeof observeRoot>;

function reservedRoot(root: RootBinding): Observation {
  return { ...root, binding: null, identity: null, readable: false };
}

export interface VaultRootEntry {
  readonly id: string;
  readonly notes: RootBinding;
  readonly metadata: RootBinding;
  readonly state?: "active" | "inactive";
}
interface Member extends VaultRootEntry {
  readonly notesWitness: Observation;
  readonly metadataWitness: Observation;
}
const spellings = (root: RootBinding) => [root.configured, root.canonical];

type RootIdentity = Observation["identity"];
type PathBinding = ReturnType<typeof capturePathBinding>;
interface Route {
  at: string;
  binding: PathBinding | null;
}

function matchingDirectory(left: RootIdentity, right: RootIdentity): boolean {
  return left?.kind === "directory" && right?.kind === "directory" &&
    left.ino !== null && left.ino === right.ino && left.dev !== null &&
    left.dev === right.dev;
}

function route(at: string, binding: PathBinding | null = null): Route {
  return { at, binding };
}

/** Spelling reserves missing paths; a matching directory inode also anchors
 * a relative suffix in the candidate's observed ancestry. Off-route nodes
 * consulted during link traversal do not grant positive containment. */
function relativeRoute(
  root: Route,
  target: Route,
  same = false,
): string | null {
  if (same ? root.at === target.at : within(root.at, target.at)) {
    return path.relative(root.at, target.at);
  }
  const identity =
    root.binding?.nodes.find((node) => node.location === root.at)?.identity ??
      null;
  if (!identity || root.binding?.crossedMissing) return null;
  const anchor = target.binding?.nodes.find((node) =>
    (same ? node.location === target.at : within(node.location, target.at)) &&
    matchingDirectory(identity, node.identity)
  );
  return anchor ? path.relative(anchor.location, target.at) : null;
}

function contains(root: Route, target: Route): boolean {
  return relativeRoute(root, target) !== null;
}

function sameRoute(root: Route, target: Route): boolean {
  return relativeRoute(root, target, true) !== null;
}

function overlaps(root: Route, target: Route): boolean {
  return contains(root, target) || contains(target, root);
}

/** Compare already-selected filesystem coordinates, not protocol keys. Callers
 * retain their own parsing, symlink and grant-witness rules. */
export function directoryRelative(
  root: string,
  target: string,
  same = false,
): string | null {
  const a = path.resolve(root), b = path.resolve(target);
  const lexical = relativeRoute(route(a), route(b), same);
  if (lexical !== null) return lexical;
  const from = capturePathBinding(a, "either"),
    to = capturePathBinding(b, "either");
  return relativeRoute(route(from.target, from), route(to.target, to), same);
}

function routes(root: RootBinding, ...observations: Observation[]): Route[] {
  return [
    ...spellings(root).map((at) => route(at)),
    ...observations.flatMap((
      { configured, canonical, binding },
    ) => [route(configured, binding), route(canonical, binding)]),
  ];
}

export function containsDirectoryPath(root: string, target: string): boolean {
  return directoryRelative(root, target) !== null;
}

/** Check the saved coordinate against the same observation used by the
 * caller to prepare its record, not a second read of the observed root. */
export function matchesObservedRoot(
  saved: string,
  observed: Observation,
): boolean {
  if (saved === observed.canonical) return true;
  if (!observed.binding) return false;
  // Compare at the saved coordinate, not at a new link destination. A link
  // anywhere along the saved canonical route invalidates that coordinate.
  let binding: PathBinding;
  try {
    binding = capturePathBinding(saved, "directory", { followLinks: false });
  } catch (error) {
    if (error instanceof ConfigBindingError) return false;
    throw error;
  }
  return sameRoute(
    route(saved, binding),
    route(observed.canonical, observed.binding),
  );
}

function intersects(
  saved: Route[],
  targets: Route[],
  subtree: boolean,
  consulted: Route[] = [],
): boolean {
  return saved.some((root) =>
    targets.some((target) =>
      contains(root, target) || subtree && contains(target, root)
    ) ||
    consulted.some((target) => contains(root, target))
  );
}

function refreshRoot(root: RootBinding): Observation | null | "unknown" {
  try {
    const observed = observeRoot(root.configured);
    return observed.binding ? observed : "unknown";
  } catch (error) {
    // A known non-directory cannot contribute a new directory reservation.
    return error instanceof ConfigBindingError ? null : "unknown";
  }
}

function observeReservation(root: RootBinding): Observation {
  const current = refreshRoot(root);
  return current && current !== "unknown" ? current : reservedRoot(root);
}

/** A candidate topology owns its exact path witnesses. It performs no writes. */
export class VaultTopology {
  readonly #members: readonly Member[];
  readonly #instance: Observation;
  constructor(
    readonly revision: number,
    instance: string,
    roots: readonly VaultRootEntry[],
    inTreeInstance: boolean,
  ) {
    this.#instance = observeRoot(instance);
    this.#members = roots.map(({ id, notes, metadata, state }) => {
      const inactive = state === "inactive";
      const notesWitness = inactive
        ? reservedRoot(notes)
        : observeRoot(notes.configured);
      const metadataWitness = inactive
        ? observeReservation(metadata)
        : observeRoot(metadata.configured);
      if (
        !inactive && ((notesWitness.binding &&
          !matchesObservedRoot(notes.canonical, notesWitness)) ||
          (metadataWitness.binding &&
            !matchesObservedRoot(metadata.canonical, metadataWitness)))
      ) throw new VaultRootError();
      return {
        id,
        state,
        notes: Object.freeze({ ...notes }),
        metadata: Object.freeze({ ...metadata }),
        notesWitness,
        metadataWitness,
      };
    });
    for (const [i, a] of this.#members.entries()) {
      if (a.state === "inactive") continue;
      for (const b of this.#members.slice(i + 1)) {
        if (b.state === "inactive") continue;
        if (
          routes(a.notes, a.notesWitness).some((at) =>
            routes(b.notes, b.notesWitness).some((other) =>
              sameRoute(at, other)
            )
          )
        ) {
          throw new VaultRootError();
        }
      }
    }
    const metadata = [
      { root: this.#instance, witness: this.#instance, owner: null },
      ...this.#members.map((m) => ({
        root: m.metadata,
        witness: m.metadataWitness,
        owner: m,
      })),
    ];
    for (const { root, witness, owner } of metadata) {
      const stateRoutes = routes(root, witness);
      for (const member of this.#members) {
        if (member.state === "inactive") continue;
        for (const at of routes(member.notes, member.notesWitness)) {
          for (const state of stateRoutes) {
            if (!overlaps(at, state)) continue;
            // The exception must hold in both namespaces. In particular, a
            // symlink named .globnotes cannot exempt its foreign destination.
            if (
              !sameRoute(at, state) &&
              path.basename(state.at) === ".globnotes" &&
              (owner
                ? routes(owner.notes, owner.notesWitness).some((own) =>
                  contains(at, own) &&
                  sameRoute(own, route(path.dirname(state.at), state.binding))
                )
                : inTreeInstance &&
                  sameRoute(at, route(path.dirname(state.at), state.binding)))
            ) continue;
            throw new VaultRootError();
          }
        }
      }
      for (const other of metadata) {
        if (other.root === root) continue;
        if (
          inTreeInstance && (!owner || !other.owner) &&
          sameRoute(
            route(root.configured, witness.binding),
            route(other.root.configured, other.witness.binding),
          ) &&
          sameRoute(
            route(root.canonical, witness.binding),
            route(other.root.canonical, other.witness.binding),
          )
        ) continue;
        if (
          routes(other.root, other.witness).some((a) =>
            stateRoutes.some((b) => overlaps(a, b))
          )
        ) {
          throw new VaultRootError();
        }
      }
    }
  }

  /** Before durable publication, reject a changed parent/link/root, including
   * changes that happen to resolve to the same pathname. */
  assertUnchanged(): void {
    const compare = (old: Observation, current: Observation) => {
      if (JSON.stringify(current) !== JSON.stringify(old)) {
        throw new VaultRootError();
      }
    };
    compare(this.#instance, observeRoot(this.#instance.configured));
    for (const member of this.#members) {
      if (member.state === "inactive") {
        compare(member.metadataWitness, observeReservation(member.metadata));
      } else {
        compare(member.notesWitness, observeRoot(member.notes.configured));
        compare(
          member.metadataWitness,
          observeRoot(member.metadata.configured),
        );
      }
    }
  }

  inspect(
    id: string,
    filename: string,
    external = false,
    subtree = false,
  ): PathOwnership {
    const own = this.#members.find((entry) =>
      entry.id === id && entry.state !== "inactive"
    );
    if (!own) return deniedPath;
    if (!own.notesWitness.readable) return unknownPath;
    const configured = path.resolve(filename);
    try {
      const current = observeRoot(own.notes.configured);
      if (
        !current.readable ||
        JSON.stringify(current.binding) !==
          JSON.stringify(own.notesWitness.binding)
      ) {
        return unknownPath;
      }
    } catch {
      return unknownPath;
    }
    let binding: ReturnType<typeof capturePathBinding>;
    try {
      binding = capturePathBinding(configured, "either");
    } catch (error) {
      return error instanceof ConfigBindingError ||
          error instanceof Deno.errors.NotADirectory
        ? deniedPath
        : unknownPath;
    }
    const targets = [
      route(configured, binding),
      route(binding.target, binding),
    ];
    const consulted = binding.nodes.map(({ location }) =>
      route(location, binding)
    );
    const protectedRoots = [
      { root: this.#instance, saved: this.#instance },
      ...this.#members.map((m) => ({
        root: m.metadata,
        saved: m.metadataWitness,
      })),
    ];
    // A late alias cannot remove an old metadata reservation or expose its
    // new destination. Recursive effects must not carry metadata with them.
    let unknown = false;
    for (const { root, saved } of protectedRoots) {
      const current = refreshRoot(root);
      unknown ||= current === "unknown";
      const observations = current && current !== "unknown"
        ? [saved, current]
        : [saved];
      if (
        intersects(routes(root, ...observations), targets, subtree, consulted)
      ) return deniedPath;
    }
    const ownRoots = routes(own.notes, own.notesWitness);
    if (
      targets.every((target) => ownRoots.some((root) => contains(root, target)))
    ) {
      // The server admin decides which notes folders overlap. A nested vault's
      // content is ordinary parent content, regardless of its availability.
      return unknown ? unknownPath : ownedPath(configured);
    }
    // Explicit grants can reach external data, not another vault's content
    // outside the selected vault. This check is not used for in-vault paths.
    if (!external) return deniedPath;
    for (const other of this.#members) {
      if (other === own || other.state === "inactive") continue;
      const current = refreshRoot(other.notes);
      unknown ||= current === "unknown";
      const observed = current && current !== "unknown"
        ? [other.notesWitness, current]
        : [other.notesWitness];
      if (
        intersects(
          routes(other.notes, ...observed),
          targets,
          subtree,
          consulted,
        )
      ) {
        return deniedPath;
      }
    }
    return unknown ? unknownPath : ownedPath(configured);
  }
}

/** Live capability injected into existing storage owners, not a new IO facade. */
export interface VaultRootPolicy {
  readonly revision: number;
  inspect(
    absolute: string,
    external?: boolean,
    subtree?: boolean,
  ): PathOwnership;
  assert(absolute: string, external?: boolean, subtree?: boolean): void;
  capture(): { assertCurrent(): void };
}

/** The existing single-vault path has no injected topology. Its owners still
 * enforce their own lexical/state/route checks. */
export function inspectOwnership(
  policy: VaultRootPolicy | undefined,
  path: string,
  external = false,
  subtree = false,
): PathOwnership {
  return policy ? policy.inspect(path, external, subtree) : ownedPath(path);
}

export function vaultRootPolicy(
  id: string,
  current: () => VaultTopology,
): VaultRootPolicy {
  return Object.freeze({
    get revision() {
      return current().revision;
    },
    inspect(absolute: string, external?: boolean, subtree?: boolean) {
      return current().inspect(id, absolute, external, subtree);
    },
    assert(absolute: string, external?: boolean, subtree?: boolean) {
      requireOwnedPath(current().inspect(id, absolute, external, subtree));
    },
    capture() {
      const captured = current();
      return Object.freeze({
        assertCurrent() {
          if (captured !== current()) throw new VaultRootError();
        },
      });
    },
  });
}
