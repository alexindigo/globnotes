// SPDX-License-Identifier: LGPL-3.0-only

/**
 * File-system notes storage, ported line-for-line from the Python
 * FileSystemNotes (server/notes/file_system/file_system.py).
 * Application writes are journalled by NoteOperations; the hub's committed
 * change stream owns index updates, not this storage layer.
 */

import type { NotesSettings } from "../config/consumers.ts";
import { serviceSettings } from "../config/consumers.ts";
import { config } from "../config/loader.ts";
import type { FileRef, Note, NoteCreate, NoteUpdate } from "./models.ts";
import {
  InvalidPathError,
  NoteExistsError,
  NoteNotFoundError,
} from "./models.ts";
import {
  isReadableNotePath,
  isValidNotePath,
  resolveInRoot,
  resolveReadableInRoot,
} from "@server/helpers.ts";
import {
  resolveTitleInfo,
  rewriteFirstH1,
  sanitizeBasename,
} from "@server/search/titles.ts";
import { logger } from "@server/logger.ts";
import { walk } from "@std/fs/walk";
import * as nodePath from "@std/path";
import {
  type StorageEffect,
  UngatedVaultWrite,
  VaultEffects,
} from "../hub/effects.ts";
import { freeName, occupied } from "../hub/gate.ts";
export type { StorageEffect } from "../hub/effects.ts";
import { versionOf } from "../hub/merge.ts";
import {
  containsDirectoryPath,
  directoryRelative,
  failInspection,
  inspectOwnership,
  matchOwnership,
  type VaultRootPolicy,
} from "../vaults/roots.ts";

const MARKDOWN_EXT = ".md";

/** Note text as Deno.readTextFileSync decodes it: lossy UTF-8, BOM kept. */
export function decodeNote(bytes: Uint8Array): string {
  return new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes);
}

// Regex patterns ported from file_system.py.
const LOCAL_REF_MD = /(!?\[[^\]]*\])\(\s*([^)\s]+)\s*\)/g;
const LOCAL_REF_HTML = /src="([^"]+)"/g;

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** H1 → basename sync resolution, shared by storage and the guarded
 * operation facade's preparation step (plan: one helper, never duplicated
 * endpoint logic). Returns the resolved new path, or null when the update
 * is content-only. */
export function resolveH1DerivedPath(
  path: string,
  oldContent: string,
  newContent: string,
): string | null {
  const oldBase = nodePath.basename(path);
  const oldH1 = resolveTitleInfo(oldBase, oldContent).h1;
  const info = resolveTitleInfo(oldBase, newContent);
  if (!info.fmTitle && info.h1 && info.h1 !== oldH1) {
    const newBase = sanitizeBasename(info.h1);
    if (newBase && newBase !== oldBase) {
      const folder = nodePath.dirname(path);
      return folder === "." ? newBase : `${folder}/${newBase}`;
    }
  }
  return null;
}

/** Optional test/diagnostic probes fired AFTER each low-level effect so
 * injected failures observe real partial state (guarded-operation tests).
 * Not used by production composition. */
export interface StorageProbes {
  afterWrite?(filePath: string): void;
  afterRename?(oldFilePath: string, newFilePath: string): void;
  afterRemove?(filePath: string): void;
}
export interface PreparedNoteUpdate {
  ownership?: { assertCurrent(): void };
  sourcePath: string;
  targetPath: string;
  sourceFile: string;
  targetFile: string;
  before: Note;
  content: string;
  inputContent?: string;
  saving: boolean;
  renaming: boolean;
  fileRefs: string;
  attachments: {
    oldPath: string;
    newPath: string;
    source: string;
    destination: string;
    directory: boolean;
  }[];
  requiredPaths: string[];
  refs: FileRef[];
}
export interface PreparedNoteCreate {
  ownership?: { assertCurrent(): void };
  path: string;
  filename: string;
  content: string;
  requiredPaths: string[];
}

function missingParents(filename: string): string[] {
  const parents: string[] = [];
  let parent = nodePath.dirname(filename);
  while (true) {
    try {
      Deno.statSync(parent);
      break;
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
    parents.push(parent);
    const next = nodePath.dirname(parent);
    if (next === parent) break;
    parent = next;
  }
  return parents;
}

export class FileSystemNotes {
  readonly storagePath: string;
  #scanCache: { ts: number; names: string[]; topology?: number } | null = null;
  #scanCacheTtl: number;

  /** Vault effects run only inside the hub gate (server/hub/gate.ts). */
  readonly effects: VaultEffects;
  constructor(
    storagePath: string,
    probes: StorageProbes = {},
    settings: NotesSettings = serviceSettings(config()).notes,
    effects: VaultEffects = new VaultEffects(storagePath),
  ) {
    this.storagePath = storagePath;
    this.effects = effects;
    this.probes = probes;
    this.#scanCacheTtl = settings.scanCacheTtlMs;
  }

  private readonly probes: StorageProbes;
  get ownership(): VaultRootPolicy | undefined {
    return this.effects.ownership;
  }

  // region public API

  create(data: NoteCreate): Note {
    return this.commitCreate(this.prepareCreate(data));
  }
  prepareCreate(data: NoteCreate): PreparedNoteCreate {
    const path = (data.path ?? "").trim();
    if (!path) throw new InvalidPathError("path cannot be empty");
    this.#validateNotePath(path);
    const filepath = this.#pathFromPath(path);
    return {
      ...(this.ownership && { ownership: this.ownership.capture() }),
      path,
      filename: filepath,
      content: data.content ?? "",
      requiredPaths: [filepath, ...missingParents(filepath)],
    };
  }
  commitCreate(prepared: PreparedNoteCreate): Note {
    prepared.ownership?.assertCurrent();
    const path = prepared.path, filepath = prepared.filename;
    if (this.ownership && this.#pathFromPath(path) !== filepath) {
      throw new InvalidPathError("Note destination changed.");
    }
    try {
      this.#mkdirParents(filepath);
      this.#writeFile(filepath, prepared.content, false);
    } catch (e) {
      if (
        e instanceof Deno.errors.AlreadyExists ||
        e instanceof Deno.errors.NotADirectory ||
        e instanceof Deno.errors.IsADirectory
      ) {
        throw new NoteExistsError(
          `Failed to create '${path}': ${(e as Error).message}`,
        );
      }
      throw e;
    }
    this.#invalidateScanCache();
    return this.#noteFromFile(path, filepath);
  }

  get(path: string): Note {
    this.#validateReadablePath(path);
    const filepath = this.#readablePath(path);
    try {
      return this.#noteFromFile(path, filepath);
    } catch (e) {
      if (e instanceof Deno.errors.NotFound) {
        throw new NoteNotFoundError(
          "The specified note cannot be found.",
        );
      }
      throw e;
    }
  }

  prepareUpdate(
    path: string,
    data: NoteUpdate,
    fileRefs = "none",
  ): PreparedNoteUpdate {
    const before = this.get(path);
    const saving = data.newContent !== undefined && data.newContent !== null;
    const derived = data.newPath === undefined || data.newPath === null
      ? saving
        ? resolveH1DerivedPath(path, before.content ?? "", data.newContent!)
        : null
      : null;
    const rawTarget = data.newPath ?? derived ?? path;
    const targetPath = rawTarget !== path ? rawTarget.trim() : path;
    if (targetPath !== path) this.#validateNotePath(targetPath);
    const sourceFile = this.#readablePath(path),
      targetFile = targetPath === path
        ? sourceFile
        : this.#pathFromPath(targetPath);
    const renaming = targetPath !== path;
    let content = saving ? data.newContent! : before.content ?? "";
    const attachments: PreparedNoteUpdate["attachments"] = [];
    let refs: FileRef[] = [];
    const oldDir = nodePath.dirname(sourceFile),
      newDir = nodePath.dirname(targetFile);
    if (renaming && (fileRefs === "move" || fileRefs === "relink")) {
      refs = this.#scanLocalRefs(content, oldDir, true, true);
      const oldRel = nodePath.relative(this.storagePath, oldDir).replace(
        /\\/g,
        "/",
      );
      const newRel = nodePath.relative(this.storagePath, newDir).replace(
        /\\/g,
        "/",
      );
      const predicted: Record<string, string> = {};
      const claimed = new Set<string>();
      for (const ref of refs) {
        const source = nodePath.join(this.storagePath, ref.path);
        const suffix = this.ownership && fileRefs === "move"
          ? directoryRelative(oldDir, source)
          : ref.path.startsWith(oldRel ? oldRel + "/" : "")
          ? ref.path.slice(oldRel.length).replace(/^\//, "")
          : null;
        if (
          fileRefs === "move" &&
          (ref.kind === "same-folder" ||
            ref.kind === "absolute" && suffix !== null)
        ) {
          if (ref.path in predicted) continue; // Referenced more than once.
          const sub = suffix ?? nodePath.relative(oldDir, source);
          let destinationPath = newRel ? newRel + "/" + sub : sub;
          if (destinationPath === ref.path) continue; // Already in place.
          // An occupied destination gets the next free "name N.ext" (never
          // overwritten); the note's link follows the new name.
          destinationPath = freeName(
            destinationPath,
            (candidate) =>
              claimed.has(candidate) ||
              occupied(nodePath.join(this.storagePath, candidate)),
          );
          claimed.add(destinationPath);
          const destination = nodePath.join(this.storagePath, destinationPath);
          this.ownership?.assert(source, false, true);
          this.ownership?.assert(destination, false, true);
          attachments.push({
            oldPath: ref.path,
            newPath: destinationPath,
            source,
            destination,
            directory: Deno.statSync(source).isDirectory,
          });
          predicted[ref.path] = destinationPath;
        }
      }
      for (const ref of refs) {
        const url = FileSystemNotes.#rebaseUrl(
          ref.url,
          oldRel,
          newRel,
          predicted,
        );
        if (url !== ref.url) {
          content = content.replace(
            new RegExp(
              `(!?\\[[^\\]]*\\])\\(\\s*${escapeRegex(ref.url)}\\s*\\)`,
              "g",
            ),
            `$1(${url})`,
          ).replace(
            new RegExp(`src="${escapeRegex(ref.url)}"`, "g"),
            `src="${url}"`,
          );
        }
      }
    }
    if (renaming) {
      const info = resolveTitleInfo(nodePath.basename(path), content);
      if (
        !info.fmTitle && info.h1 && info.h1 !== nodePath.basename(targetPath)
      ) content = rewriteFirstH1(content, nodePath.basename(targetPath));
    }
    return {
      ...(this.ownership && { ownership: this.ownership.capture() }),
      sourcePath: path,
      targetPath,
      sourceFile,
      targetFile,
      before,
      content,
      inputContent: saving ? data.newContent! : undefined,
      saving,
      renaming,
      fileRefs,
      attachments,
      refs,
      requiredPaths: [
        ...new Set([
          sourceFile,
          targetFile,
          ...missingParents(targetFile),
          ...attachments.flatMap(
            (file) => [
              file.source,
              file.destination,
              ...missingParents(file.destination),
            ],
          ),
        ]),
      ],
    };
  }

  createEffects(data: NoteCreate): string[] {
    return this.prepareCreate(data).requiredPaths;
  }
  commitUpdate(
    prepared: PreparedNoteUpdate,
    canPrune?: (path: string) => boolean,
  ): Note {
    // Consume canonical target from the shared resolver. An explicit equal
    // target prevents storage from deriving a second, different H1 operation.
    return this.update(
      prepared.sourcePath,
      { newPath: prepared.targetPath, newContent: prepared.inputContent },
      prepared.fileRefs,
      canPrune,
      prepared,
    );
  }

  update(
    path: string,
    data: NoteUpdate,
    fileRefs = "none",
    canPrune?: (path: string) => boolean,
    prepared?: PreparedNoteUpdate,
  ): Note {
    // Effects follow a prepared plan: the gate revalidates exactly that plan.
    if (!prepared) {
      return this.commitUpdate(
        this.prepareUpdate(path, data, fileRefs),
        canPrune,
      );
    }
    prepared.ownership?.assertCurrent();
    if (this.ownership) {
      const source = this.#readablePath(prepared.sourcePath);
      const target = prepared.renaming
        ? this.#pathFromPath(prepared.targetPath)
        : source;
      if (source !== prepared.sourceFile || target !== prepared.targetFile) {
        throw new InvalidPathError("Note destination changed.");
      }
      for (const item of prepared.attachments) {
        this.ownership.assert(item.source, false, item.directory);
        this.ownership.assert(item.destination, false, item.directory);
      }
    }
    this.#validateReadablePath(path);
    const oldPath = path;
    let filepath = prepared?.sourceFile ?? this.#readablePath(path);
    const oldDir = nodePath.dirname(filepath);
    const movedFiles: Record<string, string> = {};
    let contentWritten: string | null = null;

    // H1 → basename sync: a content-only edit whose first H1 changed
    // renames the file's basename (folder untouched, front-matter title
    // opts out). Default-on, Obsidian Filename-Heading-Sync style.
    if (
      (data.newPath === undefined || data.newPath === null) &&
      data.newContent !== undefined && data.newContent !== null
    ) {
      const derived = resolveH1DerivedPath(
        path,
        this.#readFile(filepath),
        data.newContent,
      );
      if (derived !== null) data.newPath = derived;
    }

    if (
      data.newPath !== undefined &&
      data.newPath !== null &&
      data.newPath !== path
    ) {
      const newPath = data.newPath.trim();
      if (!newPath) throw new InvalidPathError("path cannot be empty");
      this.#validateNotePath(newPath);
      const newFilepath = prepared?.targetFile ?? this.#pathFromPath(newPath);
      const newDir = nodePath.dirname(newFilepath);

      if (filepath !== newFilepath) {
        try {
          Deno.statSync(newFilepath);
          throw new NoteExistsError(
            `Failed to rename. '${newPath}' already exists.`,
          );
        } catch (e) {
          if (e instanceof NoteExistsError) throw e;
          // NotFound → available
        }
      }

      const actionRefs = fileRefs === "move" || fileRefs === "relink";
      if (actionRefs) {
        let currentContent: string;
        if (data.newContent !== undefined && data.newContent !== null) {
          currentContent = data.newContent;
        } else {
          currentContent = this.#readFile(filepath);
        }
        contentWritten = currentContent;
        const refs = prepared?.refs ??
          this.#scanLocalRefs(currentContent, oldDir);

        if (refs.length > 0) {
          const root = this.storagePath;
          let oldRelDir = nodePath.relative(root, oldDir).replace(/\\/g, "/");
          let newRelDir = nodePath.relative(root, newDir).replace(/\\/g, "/");
          if (oldRelDir === ".") oldRelDir = "";
          if (newRelDir === ".") newRelDir = "";

          if (fileRefs === "move") {
            // Exactly the moves prepared (and revalidated) for this commit;
            // destinations are free names, so nothing is overwritten.
            for (const planned of prepared!.attachments) {
              this.#mkdirParents(planned.destination);
              this.effects.move(planned.source, planned.destination);
              movedFiles[planned.oldPath] = planned.newPath;
            }
          }

          for (const r of refs) {
            const newUrl = FileSystemNotes.#rebaseUrl(
              r.url,
              oldRelDir,
              newRelDir,
              movedFiles,
            );
            if (newUrl !== r.url) {
              contentWritten = contentWritten!
                .replace(
                  new RegExp(
                    `(!?\\[[^\\]]*\\])\\(\\s*${escapeRegex(r.url)}\\s*\\)`,
                    "g",
                  ),
                  `$1(${newUrl})`,
                )
                .replace(
                  new RegExp(`src="${escapeRegex(r.url)}"`, "g"),
                  `src="${newUrl}"`,
                );
            }
          }

          if (data.newContent !== undefined && data.newContent !== null) {
            data.newContent = contentWritten!;
          } else {
            currentContent = contentWritten!;
          }
        }
      }

      try {
        this.#mkdirParents(newFilepath);
        this.effects.move(filepath, newFilepath);
        this.probes.afterRename?.(filepath, newFilepath);
      } catch (e) {
        if (
          e instanceof Deno.errors.AlreadyExists ||
          e instanceof Deno.errors.NotADirectory ||
          e instanceof Deno.errors.IsADirectory
        ) {
          throw new NoteExistsError(
            `Failed to rename to '${newPath}': ${(e as Error).message}`,
          );
        }
        throw e;
      }
      this.#pruneEmptyParents(oldDir, canPrune);
      if (actionRefs && contentWritten !== null) {
        this.#writeFile(newFilepath, contentWritten, true);
      }
      path = newPath;
      filepath = newFilepath;
    }

    let content: string;
    if (data.newContent !== undefined && data.newContent !== null) {
      this.#writeFile(filepath, data.newContent, true);
      content = data.newContent;
    } else {
      content = this.#readFile(filepath);
    }

    // Rename → H1 sync: after a rename, keep the first H1 in step with
    // the new basename (front-matter title opts out).
    if (oldPath !== path) {
      const newBase = nodePath.basename(path);
      const info = resolveTitleInfo(nodePath.basename(oldPath), content);
      if (!info.fmTitle && info.h1 && info.h1 !== newBase) {
        content = rewriteFirstH1(content, newBase);
        this.#writeFile(filepath, content, true);
      }
    }

    const moved = Object.entries(movedFiles).map(([o, n]) => ({
      oldPath: o,
      newPath: n,
      ...(nodePath.basename(o) === nodePath.basename(n)
        ? {}
        : { renamed: true }),
    }));
    this.#invalidateScanCache();
    return {
      ...this.#noteFromFile(path, filepath),
      content,
      movedFiles: moved,
    };
  }

  previewRename(path: string, newPath: string): FileRef[] {
    this.#validateReadablePath(path);
    this.#validateNotePath(newPath);
    const filepath = this.#readablePath(path);
    let content: string;
    try {
      content = this.#readFile(filepath);
    } catch (e) {
      if (e instanceof Deno.errors.NotFound) {
        throw new NoteNotFoundError(
          "The specified note cannot be found.",
        );
      }
      throw e;
    }
    return this.#scanLocalRefs(content, nodePath.dirname(filepath));
  }

  /** Pure preparation of the complete reference-rewrite change set: reads
   * every candidate note, computes rewritten contents, touches nothing. */
  async prepareRefsRewrite(
    oldPath: string,
    newPath: string,
  ): Promise<{ path: string; content: string }[]> {
    const root = this.storagePath;
    const changes: { path: string; content: string }[] = [];
    const topology = this.ownership?.capture();
    for await (
      const entry of walk(root, { includeDirs: false, exts: [".md"] })
    ) {
      topology?.assertCurrent();
      if (
        !matchOwnership(inspectOwnership(this.ownership, entry.path), {
          owned: () => true,
          denied: () => false,
          unknown: failInspection,
        })
      ) continue;
      let content = this.#readFile(entry.path);
      // URL spelling need not contain the raw filename (including escape case).
      const noteDir = nodePath.dirname(entry.path);
      const refs = this.#scanLocalRefs(content, noteDir, false, true);
      let changed = false;
      const noteRel = nodePath.relative(root, noteDir).replace(/\\/g, "/");
      for (const r of refs) {
        if (r.path !== oldPath) continue;
        const newUrl = FileSystemNotes.#rebaseUrl(
          r.url,
          noteRel,
          noteRel,
          { [oldPath]: newPath },
        );
        if (newUrl === r.url) continue;
        content = content
          .replace(
            new RegExp(
              `(!?\\[[^\\]]*\\])\\(\\s*${escapeRegex(r.url)}\\s*\\)`,
              "g",
            ),
            `$1(${newUrl})`,
          )
          .replace(
            new RegExp(`src="${escapeRegex(r.url)}"`, "g"),
            `src="${newUrl}"`,
          );
        changed = true;
      }
      if (changed) changes.push({ path: entry.path, content });
    }
    topology?.assertCurrent();
    return changes;
  }

  /** Sequential per-file application. Truthful accounting: returns the
   * paths actually written; on a per-file failure it stops and reports the
   * completed set plus the failing path — never a fabricated aggregate. */
  applyRefsRewrite(changes: { path: string; content: string }[]): {
    written: string[];
    failed?: { path: string; error: string };
  } {
    const written: string[] = [];
    for (const change of changes) {
      try {
        this.ownership?.assert(change.path);
        this.#writeFile(change.path, change.content, true);
      } catch (e) {
        return {
          written,
          failed: { path: change.path, error: (e as Error).message },
        };
      }
      written.push(change.path);
    }
    return { written };
  }

  async rewriteRefs(oldPath: string, newPath: string): Promise<void> {
    const changes = await this.prepareRefsRewrite(oldPath, newPath);
    const result = this.applyRefsRewrite(changes);
    if (result.failed) {
      throw new Error(
        `reference rewrite failed at '${result.failed.path}': ${result.failed.error}`,
      );
    }
  }

  delete(path: string, canPrune?: (path: string) => boolean): void {
    this.#validateReadablePath(path);
    const filepath = this.#readablePath(path);
    try {
      this.effects.remove(filepath);
      this.probes.afterRemove?.(filepath);
    } catch (e) {
      if (e instanceof Deno.errors.NotFound) {
        throw new NoteNotFoundError(
          "The specified note cannot be found.",
        );
      }
      throw e;
    }
    this.#pruneEmptyParents(nodePath.dirname(filepath), canPrune);
    this.#invalidateScanCache();
  }

  listLevel(dirPath = ""): {
    folders: { name: string; path: string }[];
    notes: string[];
  } {
    if (dirPath) this.#validateReadablePath(dirPath);
    const resolved = dirPath ? this.#folderPath(dirPath) : this.storagePath;
    let isDirectory;
    try {
      isDirectory = Deno.statSync(resolved).isDirectory;
    } catch (e) {
      if (e instanceof Deno.errors.NotFound) isDirectory = false;
      else throw e;
    }
    if (!isDirectory) {
      throw new NoteNotFoundError("The specified note cannot be found.");
    }
    const folders: { name: string; path: string }[] = [];
    const notes: string[] = [];
    for (const entry of Deno.readDirSync(resolved)) {
      if (entry.name.startsWith(".")) continue;
      if (
        !matchOwnership(
          inspectOwnership(this.ownership, nodePath.join(resolved, entry.name)),
          {
            owned: () => true,
            denied: () => false,
            unknown: () => false,
          },
        )
      ) continue;
      if (entry.isDirectory) {
        const childPath = dirPath ? `${dirPath}/${entry.name}` : entry.name;
        folders.push({ name: entry.name, path: childPath });
      } else if (entry.name.endsWith(MARKDOWN_EXT)) {
        const path = entry.name.slice(0, -MARKDOWN_EXT.length);
        notes.push(dirPath ? `${dirPath}/${path}` : path);
      }
    }
    return {
      folders: folders.sort((a, b) => a.name.localeCompare(b.name)),
      notes: notes.sort(),
    };
  }

  getPaths(): string[] {
    return this.listAllNoteFilenames().map((f) => this.#stripExt(f));
  }

  // endregion

  // region private helpers

  #pathFromPath(path: string): string {
    try {
      const relative = path + MARKDOWN_EXT;
      const resolved = resolveInRoot(
        this.storagePath,
        relative,
        this.ownership && containsDirectoryPath,
      );
      this.ownership?.assert(nodePath.join(this.storagePath, relative));
      return resolved;
    } catch (e) {
      throw new InvalidPathError((e as Error).message);
    }
  }

  /** isValidNotePath at the storage boundary: helpers throw plain Error,
   * endpoints map InvalidPathError → 400 (Python: ValueError). */
  #validateNotePath(value: string): string {
    try {
      return isValidNotePath(value);
    } catch (e) {
      throw new InvalidPathError((e as Error).message);
    }
  }

  /** Read-path: isReadableNotePath — the disk is the source of truth. */
  #validateReadablePath(value: string): string {
    try {
      return isReadableNotePath(value);
    } catch (e) {
      throw new InvalidPathError((e as Error).message);
    }
  }

  /** A folder inside the root (containment as for notes), as
   * InvalidPathError. */
  /** Read-path resolution for an existing folder: the readable-name rule
   * (existing folders may hold characters a new name can't), same
   * containment check. */
  #folderPath(path: string): string {
    try {
      const resolved = resolveReadableInRoot(
        this.storagePath,
        path,
        this.ownership && containsDirectoryPath,
      );
      this.ownership?.assert(nodePath.join(this.storagePath, path));
      return resolved;
    } catch (e) {
      throw new InvalidPathError((e as Error).message);
    }
  }

  #readablePath(path: string): string {
    try {
      const relative = path + MARKDOWN_EXT;
      const resolved = resolveReadableInRoot(
        this.storagePath,
        relative,
        this.ownership && containsDirectoryPath,
      );
      this.ownership?.assert(nodePath.join(this.storagePath, relative));
      return resolved;
    } catch (e) {
      throw new InvalidPathError((e as Error).message);
    }
  }

  #noteFromFile(path: string, filepath: string): Note {
    this.ownership?.assert(filepath);
    logger.debug(`Reading from '${filepath}'`);
    // One read: the content and the version (raw-byte hash) describe the same bytes.
    const bytes = Deno.readFileSync(filepath);
    const content = decodeNote(bytes);
    return {
      version: versionOf(bytes),
      path,
      content,
      title: resolveTitleInfo(
        nodePath.basename(path),
        content ?? "",
      ).title,
      lastModified: (Deno.statSync(filepath).mtime?.getTime() ?? 0) / 1000,
      movedFiles: [],
    };
  }

  #pruneEmptyParents(
    dirPath: string,
    canPrune?: (path: string) => boolean,
  ): void {
    const root = Deno.realPathSync(this.storagePath);
    let d = Deno.realPathSync(dirPath);
    while (d !== root && nodePath.common([root, d]) === root) {
      if (canPrune && !canPrune(d)) break;
      try {
        this.effects.removeEmptyDirectory(d);
      } catch (error) {
        if (error instanceof UngatedVaultWrite) throw error;
        break;
      }
      d = nodePath.dirname(d);
    }
  }

  #readFile(filePath: string): string {
    this.ownership?.assert(filePath);
    logger.debug(`Reading from '${filePath}'`);
    return Deno.readTextFileSync(filePath);
  }

  #writeFile(filePath: string, content: string, overwrite: boolean): void {
    this.ownership?.assert(filePath);
    logger.debug(`Writing to '${filePath}'`);
    if (overwrite) this.effects.replace(filePath, content);
    else this.effects.writeNew(filePath, content);
    this.probes.afterWrite?.(filePath);
  }
  #mkdirParents(filename: string): void {
    this.effects.mkdirParents(filename);
  }
  reconcileEffects(_effects: readonly StorageEffect[]): void {
    this.#invalidateScanCache();
  }

  /** All note filenames relative to the storage root, including hidden
   * dirs (Python `_list_all_note_filenames`; public so the indexer can
   * use it). TTL-cached; invalidated on writes. */
  listAllNoteFilenames(requireComplete = false): string[] {
    const ttl = this.#scanCacheTtl;
    const now = performance.now();
    const ownership = this.ownership;
    const topology = ownership?.revision;
    if (
      !requireComplete && this.#scanCache !== null &&
      this.#scanCache.topology === topology &&
      now - this.#scanCache.ts < ttl
    ) {
      return ownership
        ? this.#scanCache.names.filter((name) =>
          matchOwnership(
            inspectOwnership(ownership, nodePath.join(this.storagePath, name)),
            {
              owned: () => true,
              denied: () => false,
              unknown: () => false,
            },
          )
        )
        : this.#scanCache.names;
    }
    const names: string[] = [];
    const root = this.storagePath;
    let complete = true;
    function walkDir(dir: string): void {
      for (const entry of Deno.readDirSync(dir)) {
        const full = nodePath.join(dir, entry.name);
        matchOwnership(inspectOwnership(ownership, full), {
          owned: () => {
            if (entry.isDirectory) walkDir(full);
            else if (entry.name.endsWith(MARKDOWN_EXT)) {
              names.push(nodePath.relative(root, full));
            }
          },
          denied: () => {},
          unknown: markIncomplete,
        });
      }
    }
    function markIncomplete() {
      if (requireComplete) failInspection();
      complete = false;
    }
    matchOwnership(inspectOwnership(ownership, root), {
      owned: walkDir,
      denied: () => {},
      unknown: markIncomplete,
    });
    if (complete) this.#scanCache = { ts: now, names, topology };
    return names;
  }

  #invalidateScanCache(): void {
    this.#scanCache = null;
  }

  #scanLocalRefs(
    content: string,
    oldDir: string,
    checkExistence = true,
    requireInspectable = false,
  ): FileRef[] {
    const refs: FileRef[] = [];
    const allMd = content.matchAll(new RegExp(LOCAL_REF_MD.source, "g"));
    for (const m of allMd) {
      FileSystemNotes.#classifyRef(
        m[2],
        oldDir,
        refs,
        this.storagePath,
        checkExistence,
        this.ownership,
        requireInspectable,
      );
    }
    const allHtml = content.matchAll(
      new RegExp(LOCAL_REF_HTML.source, "g"),
    );
    for (const m of allHtml) {
      FileSystemNotes.#classifyRef(
        m[1],
        oldDir,
        refs,
        this.storagePath,
        checkExistence,
        this.ownership,
        requireInspectable,
      );
    }
    return refs;
  }

  static #classifyRef(
    url: string,
    oldDir: string,
    out: FileRef[],
    root: string,
    checkExistence: boolean,
    ownership?: VaultRootPolicy,
    requireInspectable = false,
  ): void {
    const oldRel = nodePath.relative(root, oldDir).replace(/\\/g, "/");
    const ref = FileSystemNotes.#localRef(url, oldRel);
    if (!ref) return;
    if (
      !matchOwnership(
        inspectOwnership(ownership, nodePath.join(root, ref.path)),
        {
          owned: () => true,
          denied: () => false,
          unknown: () => requireInspectable ? failInspection() : false,
        },
      )
    ) return;
    try {
      const resolved = resolveReadableInRoot(
        root,
        ref.path,
        ownership && containsDirectoryPath,
      );
      if (checkExistence) Deno.statSync(resolved);
    } catch {
      return;
    }
    out.push(ref);
  }

  /** One URL-to-vault identity boundary for preview, preparation, commit and
   * global rewriting. Decode exactly once; move maps compare disk filenames. */
  static #localRef(url: string, oldDir: string): FileRef | null {
    if (
      url.startsWith("http://") ||
      url.startsWith("https://") ||
      url.startsWith("//") ||
      url.startsWith("#")
    ) return null;
    let decoded: string;
    try {
      decoded = decodeURIComponent(url);
    } catch {
      return null;
    }
    let relative: string;
    let kind: FileRef["kind"];
    if (decoded.startsWith("/")) {
      relative = decoded.slice(1);
      kind = "absolute";
    } else {
      relative = (oldDir && oldDir !== "." ? oldDir + "/" : "") + decoded;
      kind = decoded.startsWith("../") || decoded.startsWith("./")
        ? "relative"
        : "same-folder";
    }
    return {
      url,
      path: nodePath.normalize(relative).replace(/\\/g, "/"),
      kind,
      ...(decoded !== url ? { decoded: true } : {}),
    };
  }

  /** Serialize decoded filenames as URL path components, never decode twice. */
  static #rebaseUrl(
    url: string,
    oldDir: string,
    newDir: string,
    movedFiles: Record<string, string>,
  ): string {
    const ref = FileSystemNotes.#localRef(url, oldDir);
    if (!ref) return url;
    const target = movedFiles[ref.path] ?? ref.path;
    // Parentheses are URI-safe but delimit bare Markdown destinations.
    const encodePath = (p: string) =>
      p.split("/").map((part) =>
        encodeURIComponent(part).replaceAll("(", "%28").replaceAll(")", "%29")
      ).join("/");
    if (!newDir) return target ? "/" + encodePath(target) : url;

    const newParts = newDir.split("/");
    const targetParts = target.split("/");
    let i = 0;
    while (
      i < Math.min(targetParts.length, newParts.length) &&
      targetParts[i] === newParts[i]
    ) i++;
    const up = newParts.length - i;
    const rest = encodePath(targetParts.slice(i).join("/"));
    if (up === 0) {
      return rest && !rest.includes("/") ? "./" + rest : rest;
    }
    return "../".repeat(up) + rest;
  }

  #stripExt(filename: string): string {
    const idx = filename.lastIndexOf(MARKDOWN_EXT);
    return idx > 0 ? filename.slice(0, idx) : filename;
  }

  // endregion
}
