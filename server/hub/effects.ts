// SPDX-License-Identifier: LGPL-3.0-only

/**
 * The only owner of filesystem mutations on vault folders and on plugin-granted
 * external roots (docs/hub.md "Write gate"). A target inside a vault needs a
 * live gate pass naming it; only the hub gate opens passes (server/hub/gate.ts),
 * and only for the synchronous effect of a checked write. Every effect is
 * journaled for the hub's record. Staging files carry a reserved name the
 * scanner never reports.
 */

import * as path from "@std/path";
import { createUuid } from "../../shared/uuid.ts";
import { containsDirectoryPath } from "../vaults/layout.ts";
import { isStagingName, STAGING_PREFIX, within } from "./paths.ts";
import { hasReservedSegment } from "./reserved_roots.ts";
import { versionOf } from "./merge.ts";
import {
  assertNoVaultSymlinks,
  isAbsenceError,
  VaultPathError,
} from "./vault_fs.ts";

export interface StorageEffect {
  kind: "write" | "rename" | "remove" | "mkdir";
  path: string;
  oldPath?: string;
  /** A failed write whose previous content could not be put back. */
  damaged?: true;
}

export interface Displacement {
  kind: "replace" | "delete" | "move";
  file: string;
  destination?: string;
  /** The file's bytes, when the effect has already read them. */
  bytes?: Uint8Array;
}

export { isStagingName, STAGING_PREFIX } from "./paths.ts";

/** Read a grant-checked file outside the vault. Write bases only describe
 * regular files, so probing a base never opens a directory or special file. */
export function readExternalFileBytes(
  file: string,
  { regularOnly = false }: { regularOnly?: boolean } = {},
): Uint8Array | null {
  try {
    if (regularOnly && !Deno.statSync(file).isFile) return null;
    return Deno.readFileSync(file);
  } catch (error) {
    if (isAbsenceError(error)) return null;
    throw error;
  }
}

/** A vault effect was attempted outside the hub gate. */
export class UngatedVaultWrite extends Error {
  constructor(readonly target: string) {
    super(`Vault write outside the hub gate: '${target}'`);
    this.name = "UngatedVaultWrite";
  }
}

/** A write failed. The file is as it was before, unless `damaged`: then the
 * previous bytes could not be put back, and the effect is in the journal. */
export class VaultWriteError extends Error {
  constructor(
    readonly file: string,
    override readonly cause: unknown,
    readonly damaged = false,
  ) {
    super(
      `Could not write '${file}'${
        damaged ? ", and what was there before could not be restored" : ""
      }: ${cause instanceof Error ? cause.message : cause}`,
      { cause },
    );
    this.name = "VaultWriteError";
  }
  /** The disk or the quota is full. */
  get full(): boolean {
    return hasSystemCode(this.cause, ["ENOSPC", "EDQUOT"]);
  }
}

/** Deno names a system error in `code`, or only by its Linux number. */
const ERROR_NUMBERS: Record<string, string> = {
  ENOSPC: "28",
  EDQUOT: "122",
};
export function hasSystemCode(
  error: unknown,
  codes: readonly string[],
): boolean {
  if (!(error instanceof Error)) return false;
  const { code } = error as { code?: unknown };
  const number = /\(os error (\d+)\)/.exec(error.message)?.[1];
  return codes.some((name) =>
    code === name ||
    (number !== undefined && ERROR_NUMBERS[name] === number)
  );
}

function writeAll(handle: Deno.FsFile, bytes: Uint8Array): void {
  let offset = 0;
  while (offset < bytes.length) {
    const count = handle.writeSync(bytes.subarray(offset));
    if (count <= 0) throw new Error("The file accepted no more bytes");
    offset += count;
  }
}

const stagingName = (directory: string): string =>
  path.join(directory, `${STAGING_PREFIX}${createUuid()}`);

/** Staging files that a plugin write is using now, in any vault. */
const inUse = new Set<string>();

/** These refusals are about the name; callers answer them as a collision. */
const nameIsTaken = (error: unknown): boolean =>
  error instanceof Deno.errors.AlreadyExists ||
  error instanceof Deno.errors.NotADirectory ||
  error instanceof Deno.errors.IsADirectory;

function assertAbsent(file: string): void {
  try {
    Deno.lstatSync(file);
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return;
    throw error;
  }
  throw new Deno.errors.AlreadyExists(`'${file}' already exists`);
}

/** Whether `file` is the very file behind `handle`. Only absence is a no: a
 * caller must not take another error for one. */
function isSameFile(handle: Deno.FsFile, file: string): boolean {
  const own = handle.statSync();
  try {
    const named = Deno.lstatSync(file);
    return own.ino !== null && own.ino === named.ino && own.dev === named.dev;
  } catch (error) {
    if (isAbsenceError(error)) return false;
    throw error;
  }
}

/** Write the bytes to a staging file and link it to `file`. A link never
 * replaces a name. Mode, group and ACL are those of any file created in this
 * folder. False: the link was refused, as on file systems without hard links
 * (EPERM, ENOTSUP, EXDEV, EMLINK, ENOSYS), and nothing is left. */
function publishComplete(file: string, bytes: Uint8Array): boolean {
  const staging = stagingName(path.dirname(file));
  const handle = Deno.openSync(staging, { write: true, createNew: true });
  try {
    writeAll(handle, bytes);
    handle.syncSync();
    try {
      Deno.linkSync(staging, file);
    } catch (error) {
      // A network folder can report a failure for a link it has made.
      if (isSameFile(handle, file)) return true;
      if (nameIsTaken(error)) throw error;
      return false;
    }
    return true;
  } finally {
    handle.close();
    try {
      Deno.removeSync(staging);
    } catch {
      // Removed when the vault starts next. The result above stands.
    }
  }
}

/** For file systems without hard links: create the file under its own name,
 * and remove it if the write fails, unless another program replaced it. */
function createDirectly(file: string, bytes: Uint8Array): void {
  const handle = Deno.openSync(file, { write: true, createNew: true });
  try {
    writeAll(handle, bytes);
  } catch (cause) {
    try {
      if (isSameFile(handle, file)) Deno.removeSync(file);
    } catch {
      throw new VaultWriteError(file, cause, true);
    }
    throw cause;
  } finally {
    handle.close();
  }
}

/** Write a file's previous bytes back after a failed write, and confirm them.
 * The times go back too: for every reader the file is unchanged. */
function putBack(
  handle: Deno.FsFile,
  file: string,
  previous: { bytes: Uint8Array; info: Deno.FileInfo },
): boolean {
  try {
    handle.truncateSync(0);
    handle.seekSync(0, Deno.SeekMode.Start);
    writeAll(handle, previous.bytes);
    handle.syncSync();
    if (versionOf(Deno.readFileSync(file)) !== versionOf(previous.bytes)) {
      return false;
    }
  } catch {
    return false;
  }
  const { atime, mtime } = previous.info;
  try {
    if (mtime) handle.utimeSync(atime ?? mtime, mtime);
  } catch {
    // Another owner's file: its content is back, only its time is newer.
  }
  return true;
}

export class ProtectedVaultRootError extends Error {
  constructor() {
    super(
      "Cannot move or remove a directory containing a protected vault or metadata root",
    );
  }
}

export function assertNotProtectingSubtree(
  target: string,
  protectedRoots: readonly string[],
  vaultRoots: readonly string[],
): void {
  const resolved = path.resolve(target);
  if (
    vaultRoots.some((root) => hasReservedSegment(resolved, root)) ||
    // Check all path reservations before attempting any filesystem inspection.
    protectedRoots.some((root) => within(resolved, path.resolve(root))) ||
    protectedRoots.some((root) => containsDirectoryPath(resolved, root))
  ) throw new ProtectedVaultRootError();
}

interface Pass {
  roots: string[];
  journal: StorageEffect[];
  capture?: (displacements: Displacement[]) => () => void;
}
let active: Pass | null = null;

/** Real path of the nearest existing ancestor plus the missing rest. */
export function canonicalLoose(target: string): string {
  const resolved = path.resolve(target);
  try {
    return Deno.realPathSync(resolved);
  } catch {
    const parent = path.dirname(resolved);
    if (parent === resolved) return resolved;
    return path.join(canonicalLoose(parent), path.basename(resolved));
  }
}

/** Whether a gate pass is open (test fixtures that write raw storage). */
export function gatePassActive(): boolean {
  return active !== null;
}

/** Open a pass for `paths` (and everything below them) for the duration of
 * the synchronous `effect`. Owner: server/hub/gate.ts (contract rule
 * `single-vault-writer`). Effects are appended to `journal`. */
export function withGatePass<T>(
  paths: readonly string[],
  journal: StorageEffect[],
  effect: () => T,
  capture?: Pass["capture"],
): T {
  if (active) throw new Error("Nested hub gate pass");
  active = { roots: paths.map(canonicalLoose), journal, capture };
  try {
    const result = effect();
    if (result instanceof Promise) {
      throw new Error("Hub gate effects must be synchronous");
    }
    return result;
  } finally {
    active = null;
  }
}

/** Filesystem effects for one vault root. Targets outside the vault (granted
 * external roots) need no pass; targets inside it need a live pass. */
export class VaultEffects {
  readonly #roots: string[];
  readonly #canonical: string;
  readonly #protectedRoots?: () => readonly string[];
  constructor(
    vaultRoot: string | { configured: string; canonical: string },
    options: { protectedRoots?: () => readonly string[] } = {},
  ) {
    const roots = typeof vaultRoot === "string"
      ? [path.resolve(vaultRoot), canonicalLoose(vaultRoot)]
      : [vaultRoot.configured, vaultRoot.canonical];
    this.#canonical = roots[1];
    this.#roots = [...new Set(roots)];
    this.#protectedRoots = options.protectedRoots;
  }

  /** Whether `target` lies inside this vault (either root spelling). */
  inVault(target: string): boolean {
    const resolved = path.resolve(target), canonical = canonicalLoose(target);
    return this.#roots.some((root) =>
      within(root, resolved) || within(root, canonical)
    );
  }

  /** A directory effect is also admitted on the route to a covered path:
   * creating a covered file's missing parents, pruning its emptied ones. */
  #admit(target: string, directory = false, allowSymlinkLeaf = false): void {
    if (!this.inVault(target)) return;
    const canonical = canonicalLoose(target);
    if (
      !active?.roots.some((root) =>
        within(root, canonical) || (directory && within(canonical, root))
      )
    ) throw new UngatedVaultWrite(target);
    this.#checkRoute(target, allowSymlinkLeaf);
  }

  #checkRoute(target: string, allowSymlinkLeaf = false): void {
    const resolved = path.resolve(target);
    const root = this.#roots.find((root) => within(root, resolved));
    if (root === undefined) return;
    assertNoVaultSymlinks(this.#canonical, path.relative(root, resolved), {
      allowMissing: true,
      allowSymlinkLeaf,
    });
  }
  #record(effect: StorageEffect): void {
    active?.journal.push(effect);
  }

  #admitMove(from: string, to: string): void {
    this.#admit(from);
    this.#admit(to);
    if (this.#protectedRoots) {
      const roots = this.#protectedRoots();
      assertNotProtectingSubtree(from, roots, this.#roots);
      assertNotProtectingSubtree(to, roots, this.#roots);
    }
  }

  /** A new file, never over an existing name. It is there completely or not
   * at all: the bytes are on disk under a staging name before the file gets
   * its own name. If that fails, the folders made for it go again too. */
  writeNew(file: string, data: string | Uint8Array): void {
    this.#admit(file);
    const bytes = typeof data === "string"
      ? new TextEncoder().encode(data)
      : data;
    try {
      assertAbsent(file);
      if (!publishComplete(file, bytes)) createDirectly(file, bytes);
    } catch (error) {
      if (error instanceof VaultWriteError) {
        // What could not be removed is there: record it as the write it is.
        this.#record({ kind: "write", path: file, damaged: true });
        throw error;
      }
      this.#forgetParents(file);
      throw nameIsTaken(error) ? error : new VaultWriteError(file, error);
    }
    this.#record({ kind: "write", path: file });
  }
  /** In-place replacement. If the write fails, the previous content is put
   * back: nothing is then recorded or offered, and the error says so. */
  replace(file: string, data: string | Uint8Array): void {
    this.#admit(file);
    const bytes = typeof data === "string"
      ? new TextEncoder().encode(data)
      : data;
    let previous: { bytes: Uint8Array; info: Deno.FileInfo };
    let handle: Deno.FsFile;
    let committed: (() => void) | undefined;
    try {
      const info = Deno.statSync(file);
      previous = { bytes: Deno.readFileSync(file), info };
    } catch (cause) {
      // Removed by another program since the caller looked.
      if (isAbsenceError(cause)) return this.writeNew(file, bytes);
      throw new VaultWriteError(file, cause);
    }
    try {
      committed = active?.capture?.([{
        kind: "replace",
        file,
        bytes: previous.bytes,
      }]);
      handle = Deno.openSync(file, { write: true, truncate: true });
    } catch (cause) {
      throw new VaultWriteError(file, cause);
    }
    let failure: VaultWriteError | undefined;
    try {
      writeAll(handle, bytes);
    } catch (cause) {
      failure = new VaultWriteError(
        file,
        cause,
        !putBack(handle, file, previous),
      );
    } finally {
      handle.close();
    }
    if (!failure || failure.damaged) {
      this.#record({
        kind: "write",
        path: file,
        ...(failure ? { damaged: true } : {}),
      });
      committed?.();
    }
    if (failure) throw failure;
  }
  mkdir(directory: string): void {
    this.#admit(directory, true);
    Deno.mkdirSync(directory);
    this.#record({ kind: "mkdir", path: directory });
  }
  /** Create every missing parent of `file`, journaling each. */
  mkdirParents(file: string): void {
    const missing: string[] = [];
    let parent = path.dirname(file);
    while (true) {
      try {
        Deno.statSync(parent);
        break;
      } catch (error) {
        if (!(error instanceof Deno.errors.NotFound)) throw error;
      }
      missing.unshift(parent);
      const next = path.dirname(parent);
      if (next === parent) break;
      parent = next;
    }
    try {
      for (const directory of missing) this.mkdir(directory);
    } catch (error) {
      this.#forgetParents(file);
      throw error instanceof UngatedVaultWrite ||
          error instanceof VaultPathError || nameIsTaken(error)
        ? error
        : new VaultWriteError(file, error);
    }
  }
  /** Remove the still empty folders this pass made for `file`, and their
   * journal entries: with the file not written, nothing happened. */
  #forgetParents(file: string): void {
    const journal = active?.journal ?? [];
    for (let index = journal.length - 1; index >= 0; index--) {
      const { kind, path: directory } = journal[index];
      if (kind !== "mkdir" || !within(directory, file)) continue;
      try {
        Deno.removeSync(directory);
      } catch {
        return; // Another file is in it: it stays, as recorded.
      }
      journal.splice(index, 1);
    }
  }
  /** Move without replacing: the destination must be absent. */
  move(from: string, to: string): void {
    this.#admitMove(from, to);
    let occupied = false;
    try {
      Deno.lstatSync(to);
      occupied = true;
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
    if (occupied) {
      throw new Deno.errors.AlreadyExists(`'${to}' already exists`);
    }
    const committed = active?.capture?.([{
      kind: "move",
      file: from,
      destination: to,
    }]);
    Deno.renameSync(from, to);
    this.#record({ kind: "rename", path: to, oldPath: from });
    committed?.();
  }
  /** Move that replaces an existing destination file the gate checked. */
  replaceByMove(from: string, to: string): void {
    this.#admitMove(from, to);
    const committed = active?.capture?.([
      { kind: "move", file: from, destination: to },
      { kind: "replace", file: to },
    ]);
    Deno.renameSync(from, to);
    this.#record({ kind: "rename", path: to, oldPath: from });
    committed?.();
  }
  remove(file: string): void {
    this.#admit(file, false, true);
    if (this.#protectedRoots) {
      assertNotProtectingSubtree(file, this.#protectedRoots(), this.#roots);
    }
    const committed = active?.capture?.([{ kind: "delete", file }]);
    Deno.removeSync(file);
    this.#record({ kind: "remove", path: file });
    committed?.();
  }
  /** Remove an empty directory (pruning). */
  removeEmptyDirectory(directory: string): void {
    this.#admit(directory, true);
    if (this.#protectedRoots) {
      assertNotProtectingSubtree(
        directory,
        this.#protectedRoots(),
        this.#roots,
      );
    }
    Deno.removeSync(directory);
    this.#record({ kind: "remove", path: directory });
  }
  /** A new staging file in `directory` (reserved name, mode 0600). Needs no
   * pass: staging is not vault content and is never reported. */
  async stage(directory: string): Promise<{ path: string; file: Deno.FsFile }> {
    this.#checkRoute(directory);
    const staging = stagingName(directory);
    const file = await Deno.open(staging, {
      read: true,
      write: true,
      createNew: true,
      mode: 0o600,
    });
    inUse.add(canonicalLoose(staging));
    return { path: staging, file };
  }
  /** Publish a staging file onto `target` (replacing it when present). */
  publish(staging: string, target: string): void {
    if (!isStagingName(staging)) throw new Error("not a staging file");
    this.#checkRoute(staging);
    this.#admit(target);
    const committed = active?.capture?.([{ kind: "replace", file: target }]);
    const used = canonicalLoose(staging);
    Deno.renameSync(staging, target);
    inUse.delete(used);
    this.#record({ kind: "write", path: target });
    committed?.();
  }
  /** Remove a staging file that will not be published. */
  discard(staging: string): void {
    if (!isStagingName(staging)) throw new Error("not a staging file");
    this.#checkRoute(staging, true);
    inUse.delete(canonicalLoose(staging));
    Deno.removeSync(staging);
  }
  /** Remove the staging files that an interrupted write left in this vault.
   * Another vault can hold the same folder, so files in use stay. Returns
   * the files it could not remove. */
  discardLeftovers(staging: readonly string[]): string[] {
    return staging.filter((file) => {
      if (inUse.has(canonicalLoose(file))) return false;
      try {
        this.discard(file);
        return false;
      } catch (error) {
        return !(error instanceof Deno.errors.NotFound);
      }
    });
  }
}
