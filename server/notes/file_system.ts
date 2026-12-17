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
import { isValidNotePath } from "@server/helpers.ts";
import {
  resolveTitleInfo,
  rewriteFirstH1,
  sanitizeBasename,
} from "@server/search/titles.ts";
import { logger } from "@server/logger.ts";
import * as nodePath from "@std/path";
import {
  type StorageEffect,
  UngatedVaultWrite,
  VaultEffects,
} from "../hub/effects.ts";
import { freeName, occupied } from "../hub/gate.ts";
export type { StorageEffect } from "../hub/effects.ts";
import { versionOf } from "../hub/merge.ts";
import { ReservedRoots } from "../hub/reserved_roots.ts";
import {
  decodeVaultText,
  isAbsenceError,
  validateVaultPath,
  VaultFs,
  VaultPathError,
  VaultRoot,
} from "../hub/vault_fs.ts";

const MARKDOWN_EXT = ".md";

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
  path: string;
  filename: string;
  content: string;
  requiredPaths: string[];
}

export class FileSystemNotes {
  readonly storagePath: string;
  readonly fs: VaultFs;
  #scanCache: { ts: number; names: string[] } | null = null;
  #scanCacheTtl: number;

  /** Vault effects run only inside the hub gate (server/hub/gate.ts). */
  readonly effects: VaultEffects;
  constructor(
    storagePath: string,
    probes: StorageProbes = {},
    settings: NotesSettings = serviceSettings(config()).notes,
    effects: VaultEffects = new VaultEffects(storagePath),
    reservedRoots = ReservedRoots.fromStatePath(
      nodePath.join(storagePath, ".globnotes"),
    ),
    fs?: VaultFs,
  ) {
    this.storagePath = storagePath;
    this.effects = effects;
    this.fs = fs ?? new VaultFs(new VaultRoot(storagePath, reservedRoots));
    this.probes = probes;
    this.#scanCacheTtl = settings.scanCacheTtlMs;
  }

  private readonly probes: StorageProbes;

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
      path,
      filename: filepath,
      content: data.content ?? "",
      requiredPaths: [filepath, ...this.#missingParents(filepath)],
    };
  }
  commitCreate(prepared: PreparedNoteCreate): Note {
    const path = prepared.path, filepath = prepared.filename;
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
    try {
      return this.#noteFromFile(
        path,
        nodePath.join(this.fs.root.canonical, path + MARKDOWN_EXT),
      );
    } catch (error) {
      if (
        error instanceof VaultPathError &&
        error.cause instanceof Deno.errors.IsADirectory
      ) {
        throw error.cause;
      }
      if (isAbsenceError(error)) {
        throw new NoteNotFoundError(
          "The specified note cannot be found.",
        );
      }
      if (error instanceof VaultPathError) throw this.#readPathError(error);
      throw error;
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
      refs = this.#scanLocalRefs(content, oldDir);
      const oldRel = nodePath.relative(this.fs.root.canonical, oldDir).replace(
        /\\/g,
        "/",
      );
      const newRel = nodePath.relative(this.fs.root.canonical, newDir).replace(
        /\\/g,
        "/",
      );
      const predicted: Record<string, string> = {};
      const claimed = new Set<string>();
      for (const ref of refs) {
        if (
          fileRefs === "move" &&
          (ref.kind === "same-folder" ||
            (ref.kind === "absolute" &&
              ref.path.startsWith(oldRel ? oldRel + "/" : "")))
        ) {
          if (ref.path in predicted) continue; // Referenced more than once.
          const sub = oldRel
            ? ref.path.slice(oldRel.length).replace(/^\//, "")
            : ref.path;
          let destinationPath = newRel ? newRel + "/" + sub : sub;
          if (destinationPath === ref.path) continue; // Already in place.
          // An occupied destination gets the next free "name N.ext" (never
          // overwritten); the note's link follows the new name.
          destinationPath = freeName(
            destinationPath,
            (candidate) =>
              claimed.has(candidate) ||
              occupied(nodePath.join(this.fs.root.canonical, candidate)),
          );
          claimed.add(destinationPath);
          const source = this.fs.resolveWriteTarget(ref.path),
            destination = this.fs.resolveWriteTarget(destinationPath);
          attachments.push({
            oldPath: ref.path,
            newPath: destinationPath,
            source,
            destination,
            directory: this.#checkAttachmentMove(ref.path),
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
          ...this.#missingParents(targetFile),
          ...attachments.flatMap(
            (file) => [
              file.source,
              file.destination,
              ...this.#missingParents(file.destination),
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

      if (
        filepath !== newFilepath &&
        this.fs.inspect(this.#relative(newFilepath), "content") !== null
      ) {
        throw new NoteExistsError(
          `Failed to rename. '${newPath}' already exists.`,
        );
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
          const root = this.fs.root.canonical;
          let oldRelDir = nodePath.relative(root, oldDir).replace(/\\/g, "/");
          let newRelDir = nodePath.relative(root, newDir).replace(/\\/g, "/");
          if (oldRelDir === ".") oldRelDir = "";
          if (newRelDir === ".") newRelDir = "";

          if (fileRefs === "move") {
            // Exactly the moves prepared (and revalidated) for this commit;
            // destinations are free names, so nothing is overwritten.
            for (const planned of prepared!.attachments) {
              this.#checkAttachmentMove(planned.oldPath);
            }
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
      if (e instanceof VaultPathError) throw this.#readPathError(e);
      throw e;
    }
    return this.#scanLocalRefs(content, nodePath.dirname(filepath));
  }

  /** Pure preparation of the complete reference-rewrite change set: reads
   * every candidate note, computes rewritten contents, touches nothing. */
  prepareRefsRewrite(
    oldPath: string,
    newPath: string,
  ): Promise<{ path: string; content: string }[]> {
    return Promise.resolve().then(() =>
      this.#collectRefRewrites(oldPath, newPath)
    );
  }

  #collectRefRewrites(
    oldPath: string,
    newPath: string,
  ): { path: string; content: string }[] {
    const root = this.fs.root.canonical;
    const changes: { path: string; content: string }[] = [];
    const walked = this.fs.walk([""], "content");
    if (walked.unknown.length) throw walked.unknown[0].error;
    for (const entry of walked.entries) {
      if (entry.kind !== "file" || !entry.relative.endsWith(MARKDOWN_EXT)) {
        continue;
      }
      let content = this.#readFile(entry.absolute);
      // URL spelling need not contain the raw filename (including escape case).
      const noteDir = nodePath.dirname(entry.absolute);
      const refs = this.#scanLocalRefs(content, noteDir, false);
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
      if (changed) changes.push({ path: entry.absolute, content });
    }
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
    let entries;
    try {
      if (dirPath) {
        const folder = this.fs.inspect(dirPath, "content");
        if (folder?.kind !== "directory") throw new Deno.errors.NotFound();
      }
      entries = this.fs.listDir(dirPath, "content");
    } catch (error) {
      if (isAbsenceError(error)) {
        throw new NoteNotFoundError("The specified note cannot be found.");
      }
      if (error instanceof VaultPathError) throw this.#readPathError(error);
      throw error;
    }
    const folders: { name: string; path: string }[] = [];
    const notes: string[] = [];
    for (const entry of entries) {
      if (entry.kind === "directory") {
        folders.push({ name: entry.name, path: entry.relative });
      } else if (entry.kind === "file" && entry.name.endsWith(MARKDOWN_EXT)) {
        notes.push(this.#stripExt(entry.relative));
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
    const relative = this.#validateNotePath(path + MARKDOWN_EXT);
    try {
      return this.fs.resolveWriteTarget(relative);
    } catch (error) {
      if (error instanceof VaultPathError) {
        throw new InvalidPathError(error.message);
      }
      throw error;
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

  /** Check the note stem before adding its on-disk extension. */
  #validateReadablePath(value: string): void {
    try {
      validateVaultPath(value, "content");
    } catch (error) {
      if (error instanceof VaultPathError) throw this.#readPathError(error);
      throw error;
    }
  }

  #readPathError(error: VaultPathError): InvalidPathError | NoteNotFoundError {
    return error.kind === "malformed"
      ? new InvalidPathError(error.message)
      : new NoteNotFoundError("The specified note cannot be found.");
  }

  #readablePath(path: string): string {
    try {
      return this.fs.resolveWriteTarget(path + MARKDOWN_EXT);
    } catch (error) {
      if (error instanceof VaultPathError) throw this.#readPathError(error);
      throw error;
    }
  }

  #relative(absolute: string): string {
    const relative = this.fs.root.relativePath(absolute);
    if (relative === null) throw new InvalidPathError("Invalid vault path.");
    return relative;
  }

  #missingParents(filename: string): string[] {
    const parents: string[] = [];
    const root = this.fs.root.canonical;
    for (
      let parent = nodePath.dirname(filename);
      parent !== root &&
      this.fs.inspect(this.#relative(parent), "content") === null;
      parent = nodePath.dirname(parent)
    ) parents.push(parent);
    return parents;
  }

  #noteFromFile(path: string, filepath: string): Note {
    logger.debug(`Reading from '${filepath}'`);
    // One read: the content and the version (raw-byte hash) describe the same bytes.
    const { bytes, mtimeMs } = this.fs.readBytes(
      this.#relative(filepath),
      {},
      "content",
    );
    const content = decodeVaultText(bytes);
    return {
      version: versionOf(bytes),
      path,
      content,
      title: resolveTitleInfo(
        nodePath.basename(path),
        content ?? "",
      ).title,
      lastModified: mtimeMs / 1000,
      movedFiles: [],
    };
  }

  #pruneEmptyParents(
    dirPath: string,
    canPrune?: (path: string) => boolean,
  ): void {
    const root = this.fs.root.canonical;
    let d = dirPath;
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
    logger.debug(`Reading from '${filePath}'`);
    return this.fs.readText(this.#relative(filePath), "content").text;
  }

  #writeFile(filePath: string, content: string, overwrite: boolean): void {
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

  /** Content note filenames, relative to the vault. TTL-cached and
   * invalidated when managed writes are recorded. */
  listAllNoteFilenames(): string[] {
    const ttl = this.#scanCacheTtl;
    const now = performance.now();
    if (this.#scanCache !== null && now - this.#scanCache.ts < ttl) {
      return this.#scanCache.names;
    }
    const walked = this.fs.walk([""], "content");
    const names = walked.entries
      .filter(({ kind, relative }) =>
        kind === "file" && relative.endsWith(MARKDOWN_EXT)
      )
      .map(({ relative }) => relative);
    if (!walked.unknown.length) this.#scanCache = { ts: now, names };
    return names;
  }

  #invalidateScanCache(): void {
    this.#scanCache = null;
  }

  #checkAttachmentMove(relative: string): boolean {
    const source = this.fs.inspect(relative, "content");
    if (!source) throw new Deno.errors.NotFound("Attachment not found");
    if (
      source.kind === "directory" &&
      this.fs.root.reserved.containsReservedDescendant(source.absolute)
    ) {
      throw new InvalidPathError(
        "Cannot move a directory attachment containing reserved vault data.",
      );
    }
    return source.kind === "directory";
  }

  #scanLocalRefs(
    content: string,
    oldDir: string,
    checkExistence = true,
  ): FileRef[] {
    const refs: FileRef[] = [];
    const allMd = content.matchAll(new RegExp(LOCAL_REF_MD.source, "g"));
    for (const m of allMd) {
      this.#classifyRef(
        m[2],
        oldDir,
        refs,
        checkExistence,
      );
    }
    const allHtml = content.matchAll(
      new RegExp(LOCAL_REF_HTML.source, "g"),
    );
    for (const m of allHtml) {
      this.#classifyRef(
        m[1],
        oldDir,
        refs,
        checkExistence,
      );
    }
    return refs;
  }

  #classifyRef(
    url: string,
    oldDir: string,
    out: FileRef[],
    checkExistence: boolean,
  ): void {
    const oldRel = nodePath.relative(this.fs.root.canonical, oldDir).replace(
      /\\/g,
      "/",
    );
    const ref = FileSystemNotes.#localRef(url, oldRel);
    if (!ref) return;
    try {
      if (this.fs.inspect(ref.path, "content") === null && checkExistence) {
        return;
      }
    } catch (error) {
      if (error instanceof VaultPathError) return;
      throw error;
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
