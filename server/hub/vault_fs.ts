// SPDX-License-Identifier: LGPL-3.0-only
import { createHash } from "node:crypto";
import * as path from "@std/path";
import { isStagingName } from "./effects.ts";
import { pathKey, within } from "./paths.ts";
import {
  hasReservedTrackedSegment,
  type ReservedRoots,
} from "./reserved_roots.ts";
import type { Observation } from "./types.ts";

export type VaultPathErrorKind = "malformed" | "refused";

export class VaultPathError extends Error {
  constructor(
    readonly kind: VaultPathErrorKind,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

/** A symlink is excluded from reads but still observed for namespace counts. */
export class VaultSymlinkError extends VaultPathError {
  constructor(readonly relative: string) {
    super("refused", "Vault route contains a symlink");
  }
}

export class VaultStorageIoError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
  }
}

export class VaultUnstableReadError extends Error {}

export function isAbsenceError(error: unknown): boolean {
  return error instanceof Deno.errors.NotFound ||
    error instanceof Deno.errors.NotADirectory ||
    (typeof error === "object" && error !== null && "code" in error &&
      error.code === "ENOTDIR");
}

export type RootIdentity = { dev: number | null; ino: number | null };

export function verifyHealthyRoot(
  root: string,
  expected: RootIdentity | null,
): { ok: true; identity: RootIdentity } | { ok: false; reason: string } {
  try {
    const info = Deno.statSync(root);
    if (!info.isDirectory) {
      return { ok: false, reason: "Vault root is not a directory" };
    }
    const identity = { dev: info.dev ?? null, ino: info.ino ?? null };
    if (
      expected && expected.dev !== null && expected.ino !== null &&
      (identity.dev !== expected.dev || identity.ino !== expected.ino)
    ) return { ok: false, reason: "Vault root identity changed" };
    return { ok: true, identity };
  } catch (error) {
    return { ok: false, reason: String(error) };
  }
}

export class VaultRoot {
  readonly configured: string;
  readonly canonical: string;
  readonly #identity: RootIdentity;

  constructor(notesPath: string | VaultRoot, readonly reserved: ReservedRoots) {
    if (notesPath instanceof VaultRoot) {
      this.configured = notesPath.configured;
      this.canonical = notesPath.canonical;
      this.#identity = notesPath.#identity;
      return;
    }
    this.configured = path.resolve(notesPath);
    try {
      this.canonical = Deno.realPathSync(notesPath);
    } catch (cause) {
      throw new VaultStorageIoError("Could not resolve vault root", { cause });
    }
    const root = verifyHealthyRoot(this.canonical, null);
    if (!root.ok) throw new VaultStorageIoError(root.reason);
    this.#identity = root.identity;
  }

  /** Add the store reservation without rebinding the captured vault directory. */
  withReservedState(statePath: string): VaultRoot {
    const reserved = this.reserved.withAdditional(statePath);
    return reserved === this.reserved ? this : new VaultRoot(this, reserved);
  }

  verifyHealthy(): ReturnType<typeof verifyHealthyRoot> {
    return verifyHealthyRoot(this.canonical, this.#identity);
  }

  relativePath(absolute: string): string | null {
    const resolved = path.resolve(absolute);
    // An alias can itself live inside the canonical root. Prefer its spelling.
    for (const root of [this.configured, this.canonical]) {
      if (within(root, resolved)) {
        return path.relative(root, resolved).split(path.SEPARATOR).join("/");
      }
    }
    return null;
  }
}

export interface VaultDirEntry {
  name: string;
  relative: string;
  absolute: string;
  kind: "file" | "directory" | "symlink" | "other";
}

export interface VaultEntry extends RootIdentity {
  relative: string;
  absolute: string;
  kind: Exclude<VaultDirEntry["kind"], "symlink">;
  size: number;
  mtimeMs: number;
}

/** The driver protocol checks an observed entry's kind before metadata policy. */
export class VaultReservedEntryError extends VaultPathError {
  constructor(
    readonly relative: string,
    readonly entryKind: VaultEntry["kind"],
  ) {
    super("refused", "Reserved vault path");
  }
}

function entryKind(
  info: Pick<Deno.FileInfo, "isFile" | "isDirectory">,
): VaultEntry["kind"] {
  return info.isFile ? "file" : info.isDirectory ? "directory" : "other";
}

function stable(before: Deno.FileInfo, after: Deno.FileInfo, read: number) {
  return read === before.size && before.size === after.size &&
    before.mtime?.getTime() === after.mtime?.getTime();
}

function retryUnstableRead<T>(read: () => T): T {
  for (let attempt = 1;; attempt++) {
    try {
      return read();
    } catch (error) {
      if (attempt === 3 || !(error instanceof VaultUnstableReadError)) {
        throw error;
      }
    }
  }
}

function closeRead(handle: Deno.FsFile) {
  try {
    handle.close();
  } catch (cause) {
    throw new VaultStorageIoError("Could not close vault file", { cause });
  }
}

/** Read and inspect the tracked hub namespace without following descendant links. */
export class VaultFs {
  constructor(readonly root: VaultRoot) {}

  #healthyRoot(): RootIdentity {
    const check = this.root.verifyHealthy();
    if (!check.ok) throw new VaultStorageIoError(check.reason);
    return check.identity;
  }

  #reservedPath(
    relative: string,
    identity: RootIdentity,
    reserved: ReservedRoots,
  ): boolean {
    return hasReservedTrackedSegment(relative) ||
      relative.split("/").some(isStagingName) ||
      reserved.matchesIdentity(identity);
  }

  inspect(
    relative: string,
    reserved = this.root.reserved,
  ): VaultEntry | null {
    const parts = relative.split("/");
    if (
      relative.includes("\0") ||
      parts.some((part) => !part || part === "." || part === "..")
    ) throw new VaultPathError("malformed", "Malformed vault path");
    const rootIdentity = this.#healthyRoot();
    const target = path.join(this.root.canonical, relative);
    let absolute = this.root.canonical;
    try {
      if (this.#reservedPath(relative, rootIdentity, reserved)) {
        throw new VaultPathError("refused", "Reserved vault path");
      }
      let info!: Deno.FileInfo;
      for (const [index, part] of parts.entries()) {
        absolute = path.join(absolute, part);
        info = Deno.lstatSync(absolute);
        if (info.isSymlink) {
          throw new VaultSymlinkError(parts.slice(0, index + 1).join("/"));
        }
        if (reserved.matchesIdentity(info)) {
          throw new VaultReservedEntryError(
            parts.slice(0, index + 1).join("/"),
            entryKind(info),
          );
        }
      }
      if (reserved.containsCanonical(target)) {
        throw new VaultReservedEntryError(relative, entryKind(info));
      }
      return {
        relative,
        absolute,
        kind: entryKind(info),
        size: info.size,
        mtimeMs: info.mtime?.getTime() ?? 0,
        dev: info.dev ?? null,
        ino: info.ino ?? null,
      };
    } catch (error) {
      if (error instanceof VaultPathError) throw error;
      if (isAbsenceError(error)) {
        this.#healthyRoot();
        try {
          if (reserved.containsCanonical(target)) {
            throw new VaultPathError("refused", "Reserved vault path");
          }
        } catch (cause) {
          if (cause instanceof VaultPathError) throw cause;
          throw new VaultStorageIoError("Could not inspect vault path", {
            cause,
          });
        }
        return null;
      }
      throw new VaultStorageIoError("Could not inspect vault path", {
        cause: error,
      });
    }
  }

  openRead(
    relative: string,
    reserved = this.root.reserved,
  ): { handle: Deno.FsFile; info: Deno.FileInfo; absolute: string } {
    const entry = this.inspect(relative, reserved);
    if (!entry) throw new Deno.errors.NotFound("Vault file not found");
    if (entry.kind !== "file") {
      throw new VaultPathError("refused", "Vault path is not a file");
    }
    let handle: Deno.FsFile | undefined;
    try {
      handle = Deno.openSync(entry.absolute, { read: true });
      const info = handle.statSync();
      if (!info.isFile) {
        throw new VaultPathError("refused", "Vault path is not a file");
      }
      if (reserved.matchesIdentity(info)) {
        throw new VaultReservedEntryError(relative, entryKind(info));
      }
      this.#healthyRoot();
      return { handle, info, absolute: entry.absolute };
    } catch (error) {
      if (handle) closeRead(handle);
      if (
        error instanceof VaultPathError ||
        error instanceof VaultStorageIoError
      ) throw error;
      if (!handle && isAbsenceError(error)) {
        this.#healthyRoot();
        throw new Deno.errors.NotFound("Vault file not found", {
          cause: error,
        });
      }
      throw new VaultStorageIoError("Could not open vault file", {
        cause: error,
      });
    }
  }

  readBytes(
    relative: string,
    options: { maxBytes?: number } = {},
  ): { bytes: Uint8Array; size: number; mtimeMs: number } {
    return retryUnstableRead(() =>
      this.#readBytesOnce(relative, options.maxBytes)
    );
  }

  #readBytesOnce(relative: string, maxBytes: number | undefined) {
    const { handle, info } = this.openRead(relative);
    try {
      if (maxBytes !== undefined && info.size > maxBytes) {
        throw new RangeError("Vault file exceeds maximum read size");
      }
      const bytes = new Uint8Array(info.size);
      let size = 0;
      let after: Deno.FileInfo;
      try {
        while (size < bytes.length) {
          const length = handle.readSync(bytes.subarray(size));
          if (length === null) break;
          size += length;
        }
        after = handle.statSync();
      } catch (cause) {
        throw new VaultStorageIoError("Could not read vault file", { cause });
      }
      if (!stable(info, after, size)) {
        throw new VaultUnstableReadError("Vault file changed during read");
      }
      return { bytes, size, mtimeMs: info.mtime?.getTime() ?? 0 };
    } finally {
      closeRead(handle);
    }
  }

  /** Hash a tracked file; only confirmed absence returns null. */
  hashFile(relative: string): Observation | null {
    return retryUnstableRead(() => this.#hashFileOnce(relative));
  }

  #hashFileOnce(relative: string): Observation | null {
    let opened: ReturnType<VaultFs["openRead"]>;
    try {
      opened = this.openRead(relative);
    } catch (error) {
      if (isAbsenceError(error)) return null;
      throw error;
    }
    const { handle, info } = opened;
    try {
      const hash = createHash("sha256");
      const buffer = new Uint8Array(64 * 1024);
      let size = 0, length: number | null;
      while ((length = handle.readSync(buffer)) !== null) {
        size += length;
        hash.update(buffer.subarray(0, length));
      }
      if (!stable(info, handle.statSync(), size)) {
        throw new VaultUnstableReadError("File changed during hub observation");
      }
      return {
        key: pathKey(relative),
        diskPath: relative,
        hash: hash.digest("hex"),
        size,
        mtimeMs: info.mtime?.getTime() ?? 0,
      };
    } catch (cause) {
      if (cause instanceof VaultUnstableReadError) throw cause;
      throw new VaultStorageIoError("Could not hash vault file", { cause });
    } finally {
      closeRead(handle);
    }
  }

  listDir(relative = ""): VaultDirEntry[] {
    const { canonical, reserved } = this.root;
    let absolute = canonical;
    if (relative) {
      const entry = this.inspect(relative);
      if (!entry) throw new Deno.errors.NotFound("Vault directory not found");
      if (entry.kind !== "directory") {
        throw new VaultPathError("refused", "Vault path is not a directory");
      }
      absolute = entry.absolute;
    } else {
      const identity = this.#healthyRoot();
      try {
        if (
          reserved.matchesIdentity(identity) ||
          reserved.containsCanonical(canonical)
        ) throw new VaultPathError("refused", "Reserved vault path");
      } catch (cause) {
        if (cause instanceof VaultPathError) throw cause;
        throw new VaultStorageIoError("Could not inspect vault root", {
          cause,
        });
      }
    }
    try {
      return [...Deno.readDirSync(absolute)]
        .filter((entry) =>
          !reserved.isReservedName(entry.name) && !isStagingName(entry.name)
        )
        .sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)
        .map((entry) => ({
          name: entry.name,
          relative: relative ? `${relative}/${entry.name}` : entry.name,
          absolute: path.join(absolute, entry.name),
          kind: entry.isSymlink ? "symlink" : entryKind(entry),
        }));
    } catch (cause) {
      throw new VaultStorageIoError("Could not list vault directory", {
        cause,
      });
    }
  }

  walk(scopes: readonly string[] = [""]): {
    entries: VaultDirEntry[];
    symlinks: number;
    unknown: Array<{ path: string; error: unknown }>;
  } {
    const entries: VaultDirEntry[] = [];
    const unknown: Array<{ path: string; error: unknown }> = [];
    let symlinks = 0;
    const visited = new Set<string>();
    const visit = (relative: string, listed?: VaultDirEntry) => {
      if (visited.has(relative)) return;
      visited.add(relative);
      if (listed?.kind === "symlink") {
        entries.push(listed);
        symlinks++;
        return;
      }
      try {
        const entry = relative ? this.inspect(relative) : {
          absolute: this.root.canonical,
          relative,
          kind: "directory",
        } as const;
        if (!entry) return;
        const dirEntry = { ...entry, name: path.basename(relative) };
        if (entry.kind === "directory") {
          if (relative) entries.push(dirEntry);
          const children = this.listDir(relative);
          if (!relative) entries.push(dirEntry);
          for (const child of children) visit(child.relative, child);
        } else entries.push(dirEntry);
      } catch (error) {
        if (error instanceof VaultSymlinkError) {
          symlinks++;
          if (error.relative === relative) {
            entries.push({
              name: path.basename(relative),
              relative,
              absolute: path.join(this.root.canonical, relative),
              kind: "symlink",
            });
          }
        } else if (
          !(error instanceof VaultPathError) &&
          (!relative || !isAbsenceError(error) &&
              !(error instanceof VaultStorageIoError &&
                isAbsenceError(error.cause)))
        ) unknown.push({ path: relative, error });
      }
    };
    const before = this.root.verifyHealthy();
    if (!before.ok) {
      return {
        entries,
        symlinks,
        unknown: [{ path: "", error: before.reason }],
      };
    }
    for (const relative of scopes) visit(relative);
    const after = this.root.verifyHealthy();
    if (!after.ok) {
      return {
        entries: [],
        symlinks: 0,
        unknown: [{ path: "", error: after.reason }],
      };
    }
    return {
      entries: unknown.some(({ path }) => path === "") ? [] : entries,
      symlinks,
      unknown,
    };
  }
}
