// SPDX-License-Identifier: LGPL-3.0-only
import { createHash } from "node:crypto";
import * as path from "@std/path";
import { isStagingFileName, isStagingName, pathKey, within } from "./paths.ts";
import {
  hasReservedTrackedSegment,
  type ReservedRoots,
} from "./reserved_roots.ts";
import type { Observation } from "./types.ts";

export type VaultPathErrorKind = "malformed" | "refused";
export type VaultNamespace = "tracked" | "content";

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

export function validateVaultPath(
  relative: string,
  namespace: VaultNamespace,
): string[] {
  const parts = relative.split("/");
  if (
    relative.includes("\0") ||
    parts.some((part) => !part || part === "." || part === "..") ||
    (namespace === "content" && relative.includes("\\"))
  ) throw new VaultPathError("malformed", "Malformed vault path");
  if (
    hasReservedTrackedSegment(relative) || parts.some(isStagingName) ||
    (namespace === "content" &&
      (parts[0] === "_" || parts.some((part) => part.startsWith("."))))
  ) throw new VaultPathError("refused", "Reserved vault path");
  return parts;
}

function inspectRoute(
  root: string,
  parts: readonly string[],
  allowSymlinkLeaf = false,
  onEntry?: (info: Deno.FileInfo, index: number) => void,
): Deno.FileInfo {
  let absolute = root;
  let info!: Deno.FileInfo;
  for (const [index, part] of parts.entries()) {
    absolute = path.join(absolute, part);
    info = Deno.lstatSync(absolute);
    if (info.isSymlink && (!allowSymlinkLeaf || index < parts.length - 1)) {
      throw new VaultSymlinkError(parts.slice(0, index + 1).join("/"));
    }
    onEntry?.(info, index);
  }
  return info;
}

/** The caller supplies a canonical root and its uncanonicalized descendant.
 * Removing a link itself is safe; using it as a route component is not. */
export function assertNoVaultSymlinks(
  root: string,
  relative: string,
  options: { allowMissing?: boolean; allowSymlinkLeaf?: boolean } = {},
): void {
  if (!relative) return;
  try {
    inspectRoute(
      root,
      relative.split(path.SEPARATOR),
      options.allowSymlinkLeaf,
    );
  } catch (error) {
    if (!options.allowMissing || !isAbsenceError(error)) throw error;
  }
}

/** Check the original grant request when its resolved target is in the vault. */
export function assertNoVaultGrantSymlinks(
  configuredRoot: string,
  canonicalRoot: string,
  requested: string,
  resolved: string,
): void {
  if (!within(canonicalRoot, resolved)) return;
  const candidate = path.resolve(canonicalRoot, requested);
  for (const root of [path.resolve(configuredRoot), canonicalRoot]) {
    if (!within(root, candidate)) continue;
    assertNoVaultSymlinks(canonicalRoot, path.relative(root, candidate), {
      allowMissing: true,
    });
    return;
  }
}

export type RootIdentity = { dev: number | null; ino: number | null };

function verifyRootIdentity(
  info: Deno.FileInfo,
  expected: RootIdentity | null,
): { ok: true; identity: RootIdentity } | { ok: false; reason: string } {
  if (!info.isDirectory) {
    return { ok: false, reason: "Vault root is not a directory" };
  }
  const identity = { dev: info.dev ?? null, ino: info.ino ?? null };
  if (
    expected && expected.dev !== null && expected.ino !== null &&
    (identity.dev !== expected.dev || identity.ino !== expected.ino)
  ) return { ok: false, reason: "Vault root identity changed" };
  return { ok: true, identity };
}

export function verifyHealthyRoot(
  root: string,
  expected: RootIdentity | null,
): { ok: true; identity: RootIdentity } | { ok: false; reason: string } {
  try {
    return verifyRootIdentity(Deno.statSync(root), expected);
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

  verifyHealthy(
    { requireReadable = false }: { requireReadable?: boolean } = {},
  ): ReturnType<typeof verifyHealthyRoot> {
    const health = verifyHealthyRoot(this.canonical, this.#identity);
    if (!requireReadable || !health.ok) return health;
    // Check identity and read access on one handle without listing the vault.
    try {
      const directory = Deno.openSync(this.canonical, { read: true });
      try {
        return verifyRootIdentity(directory.statSync(), this.#identity);
      } finally {
        directory.close();
      }
    } catch (error) {
      return { ok: false, reason: String(error) };
    }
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
  /** Available for entries inspected during a walk. */
  mtimeMs?: number;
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

/** Read and inspect one vault without following descendant links. */
export class VaultFs {
  constructor(readonly root: VaultRoot) {}

  #healthyRoot(): RootIdentity {
    const check = this.root.verifyHealthy();
    if (!check.ok) throw new VaultStorageIoError(check.reason);
    return check.identity;
  }

  /** Filter a previously observed tracked filename without re-observing disk.
   * Filesystem reads and effects still check the current route independently. */
  acceptsTrackedPath(relative: string, namespace: VaultNamespace): boolean {
    try {
      validateVaultPath(relative, namespace);
      return true;
    } catch (error) {
      if (error instanceof VaultPathError) return false;
      throw error;
    }
  }

  inspect(
    relative: string,
    namespaceOrReserved: VaultNamespace | ReservedRoots = "tracked",
  ): VaultEntry | null {
    const namespace = typeof namespaceOrReserved === "string"
      ? namespaceOrReserved
      : "tracked";
    const reserved = typeof namespaceOrReserved === "string"
      ? this.root.reserved
      : namespaceOrReserved;
    const parts = validateVaultPath(relative, namespace);
    const rootIdentity = this.#healthyRoot();
    const target = path.join(this.root.canonical, relative);
    try {
      if (reserved.matchesIdentity(rootIdentity)) {
        throw new VaultPathError("refused", "Reserved vault path");
      }
      const info = inspectRoute(
        this.root.canonical,
        parts,
        false,
        (info, index) => {
          if (reserved.matchesIdentity(info)) {
            throw new VaultReservedEntryError(
              parts.slice(0, index + 1).join("/"),
              entryKind(info),
            );
          }
        },
      );
      if (reserved.containsCanonical(target)) {
        throw new VaultReservedEntryError(relative, entryKind(info));
      }
      return {
        relative,
        absolute: target,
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
    namespaceOrReserved: VaultNamespace | ReservedRoots = "tracked",
  ): { handle: Deno.FsFile; info: Deno.FileInfo; absolute: string } {
    const entry = this.inspect(relative, namespaceOrReserved);
    if (!entry) throw new Deno.errors.NotFound("Vault file not found");
    if (entry.kind !== "file") {
      throw new VaultPathError("refused", "Vault path is not a file", {
        cause: entry.kind === "directory"
          ? new Deno.errors.IsADirectory()
          : undefined,
      });
    }
    const reserved = typeof namespaceOrReserved === "string"
      ? this.root.reserved
      : namespaceOrReserved;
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
    namespace: VaultNamespace = "tracked",
  ): { bytes: Uint8Array; size: number; mtimeMs: number } {
    return retryUnstableRead(() =>
      this.#readBytesOnce(relative, options.maxBytes, namespace)
    );
  }

  readText(
    relative: string,
    namespace: VaultNamespace = "content",
  ): { text: string; size: number; mtimeMs: number } {
    const { bytes, size, mtimeMs } = this.readBytes(relative, {}, namespace);
    return { text: decodeVaultText(bytes), size, mtimeMs };
  }

  resolveWriteTarget(
    relative: string,
    namespace: VaultNamespace = "content",
  ): string {
    return this.inspect(relative, namespace)?.absolute ??
      path.join(this.root.canonical, relative);
  }

  #readBytesOnce(
    relative: string,
    maxBytes: number | undefined,
    namespace: VaultNamespace,
  ) {
    const { handle, info } = this.openRead(relative, namespace);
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
  hashFile(
    relative: string,
    namespace: VaultNamespace = "tracked",
  ): Observation | null {
    return retryUnstableRead(() => this.#hashFileOnce(relative, namespace));
  }

  #hashFileOnce(
    relative: string,
    namespace: VaultNamespace,
  ): Observation | null {
    let opened: ReturnType<VaultFs["openRead"]>;
    try {
      opened = this.openRead(relative, namespace);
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

  listDir(
    relative = "",
    namespace: VaultNamespace = "tracked",
  ): VaultDirEntry[] {
    const entries = this.#listDir(relative, namespace);
    if (namespace === "tracked") return entries;
    return entries.flatMap(({ relative, name }) => {
      try {
        const entry = this.inspect(relative, namespace);
        return entry ? [{ ...entry, name }] : [];
      } catch (error) {
        if (error instanceof VaultPathError) return [];
        throw error;
      }
    });
  }

  #listDir(
    relative: string,
    namespace: VaultNamespace,
    onStaging?: (absolute: string) => void,
  ): VaultDirEntry[] {
    const { canonical, reserved } = this.root;
    let absolute = canonical;
    if (relative) {
      const entry = this.inspect(relative, namespace);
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
        .sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)
        .map((entry): VaultDirEntry => ({
          name: entry.name,
          relative: relative ? `${relative}/${entry.name}` : entry.name,
          absolute: path.join(absolute, entry.name),
          kind: entry.isSymlink ? "symlink" : entryKind(entry),
        }))
        .filter((entry) => {
          if (entry.kind === "file" && isStagingFileName(entry.name)) {
            onStaging?.(entry.absolute);
          }
          return (namespace === "tracked" || entry.kind !== "symlink") &&
            this.acceptsTrackedPath(entry.relative, namespace);
        });
    } catch (cause) {
      throw new VaultStorageIoError("Could not list vault directory", {
        cause,
      });
    }
  }

  /** The staging files in this vault. They are not vault content: no other
   * read reports them. Links and reserved folders are not entered. */
  stagingFiles(): string[] {
    const found: string[] = [];
    const visit = (relative: string) => {
      let entries: VaultDirEntry[];
      try {
        entries = this.#listDir(relative, "tracked", (file) => {
          found.push(file);
        });
      } catch {
        return; // A folder that can't be read is the scan's to report.
      }
      for (const { kind, relative } of entries) {
        if (kind === "directory") visit(relative);
      }
    };
    visit("");
    return found;
  }

  walk(
    scopes: readonly string[] = [""],
    namespace: VaultNamespace = "tracked",
  ): {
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
        const entry = relative ? this.inspect(relative, namespace) : {
          absolute: this.root.canonical,
          relative,
          kind: "directory",
        } as const;
        if (!entry) return;
        const dirEntry = { ...entry, name: path.basename(relative) };
        if (entry.kind === "directory") {
          if (relative) entries.push(dirEntry);
          const children = this.#listDir(relative, namespace);
          if (!relative) entries.push(dirEntry);
          for (const child of children) visit(child.relative, child);
        } else entries.push(dirEntry);
      } catch (error) {
        if (namespace === "tracked" && error instanceof VaultSymlinkError) {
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

/** Lossy UTF-8 that preserves a leading BOM, like Deno's text file API. */
export function decodeVaultText(bytes: Uint8Array): string {
  return new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes);
}
