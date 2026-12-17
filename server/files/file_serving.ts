// SPDX-License-Identifier: LGPL-3.0-only

/**
 * File serving, ported from the Python server's files/file_serving.py.
 *
 * Serves and accepts files from anywhere in the notes tree (no special
 * attachments directory). Serving policy mirrors the Python server:
 * TEXT_EXTENSIONS → text/plain, SVG → media type + CSP, everything else
 * that is not browser-renderable → forced download, so script-capable
 * files (e.g. .html) can never execute within the application's origin.
 */

import * as path from "@std/path";
import { isValidNotePath } from "../helpers.ts";
import { logger } from "../logger.ts";
import { guessType } from "./mimetypes.ts";
import { VaultEffects } from "../hub/effects.ts";
import { ReservedRoots } from "../hub/reserved_roots.ts";
import {
  isAbsenceError,
  VaultFs,
  VaultPathError,
  VaultRoot,
} from "../hub/vault_fs.ts";

const MARKDOWN_EXT = ".md";

// Extensions served inline (browser-renderable). Everything else is served
// as a forced download, so script-capable files (e.g. .html) can never
// execute within the application's origin.
const INLINE_EXTENSIONS = new Set([
  ".avif",
  ".bmp",
  ".css",
  ".flac",
  ".gif",
  ".ico",
  ".jpeg",
  ".jpg",
  ".json",
  ".m4a",
  ".mov",
  ".mp3",
  ".mp4",
  ".oga",
  ".ogg",
  ".pdf",
  ".png",
  ".svg",
  ".webm",
  ".webp",
  ".xml",
]);

// Extensions served as plain text (including markdown, so raw notes can be
// fetched directly - useful for agents).
const TEXT_EXTENSIONS = new Set([
  ".csv",
  ".log",
  ".md",
  ".txt",
  ".yaml",
  ".yml",
]);

const SVG_EXT = ".svg";

/** A served file: body plus response metadata. */
export interface ServedFile {
  body: Uint8Array;
  mediaType: string;
  /** Set when the response is a forced download. */
  downloadName: string | null;
  headers: Record<string, string>;
}

export interface FileCreateResponse {
  filename: string;
  url: string;
}

export class NotADirectoryError extends Error {}
export class FileNotFoundError extends Error {}
export class ValueError extends Error {}

/** Python `urllib.parse.quote(value)` (safe="/"): percent-encode every
 * byte outside the RFC 3986 unreserved set. */
function pyQuote(value: string): string {
  let out = "";
  for (const b of new TextEncoder().encode(value)) {
    const c = String.fromCharCode(b);
    out += /[A-Za-z0-9_.~-]/.test(c)
      ? c
      : "%" + b.toString(16).toUpperCase().padStart(2, "0");
  }
  return out;
}

export class FileServing {
  readonly storagePath: string;
  /** Vault effects run only inside the hub gate (server/hub/gate.ts). */
  readonly effects: VaultEffects;
  readonly fs: VaultFs;

  constructor(
    storagePath: string,
    effects: VaultEffects = new VaultEffects(storagePath),
    reservedRoots?: ReservedRoots,
    fs?: VaultFs,
  ) {
    this.storagePath = storagePath;
    this.effects = effects;
    try {
      this.fs = fs ?? new VaultFs(
        new VaultRoot(
          storagePath,
          reservedRoots ??
            ReservedRoots.fromStatePath(path.join(storagePath, ".globnotes")),
        ),
      );
    } catch {
      throw new NotADirectoryError(
        `'${this.storagePath}' is not a valid directory.`,
      );
    }
  }

  get(relPath: string, assertCurrent: () => void = () => {}): ServedFile {
    assertCurrent();
    let body: Uint8Array;
    try {
      ({ bytes: body } = this.fs.readBytes(relPath, {}, "content"));
    } catch (error) {
      if (error instanceof VaultPathError && error.kind === "malformed") {
        throw new ValueError("Invalid file path.");
      }
      if (error instanceof VaultPathError || isAbsenceError(error)) {
        throw new FileNotFoundError(`'${relPath}' not found.`);
      }
      throw error;
    }
    const ext = path.extname(relPath).toLowerCase();
    const headers: Record<string, string> = {};
    let downloadName: string | null = null;
    let mediaType: string;
    if (TEXT_EXTENSIONS.has(ext)) {
      mediaType = "text/plain; charset=utf-8";
    } else if (ext === SVG_EXT) {
      // SVG can carry script; neutralise it even when the file is
      // opened as a top-level document.
      mediaType = "image/svg+xml";
      headers["Content-Security-Policy"] = "script-src 'none'";
    } else {
      mediaType = guessType(relPath) ?? "application/octet-stream";
      // Starlette appends charset to text/* types.
      if (mediaType.startsWith("text/")) mediaType += "; charset=utf-8";
    }
    if (!INLINE_EXTENSIONS.has(ext) && !TEXT_EXTENSIONS.has(ext)) {
      // Forced download.
      downloadName = path.basename(relPath);
    }
    assertCurrent();
    return {
      body,
      mediaType,
      downloadName,
      headers,
    };
  }

  create(
    directory: string,
    rawFilename: string,
    body: Uint8Array,
  ): FileCreateResponse {
    return this.commitCreate(this.prepareCreate(directory, rawFilename), body);
  }

  /** Pure preparation: validate + resolve the collision-adjusted target
   * name. No directory creation, no write — the guarded facade discloses
   * this exact name to pre-hooks before any filesystem effect. */
  prepareCreate(
    directory: string,
    rawFilename: string,
  ): { directory: string; filename: string; filepath: string } {
    this.#validateUploadDirectory(directory);
    const filename = FileServing.validatedFilename(rawFilename);
    const relative = directory ? `${directory}/${filename}` : filename;
    let target = this.#uploadTarget(relative);
    let resolved = filename;
    if (target.entry?.kind === "file") {
      resolved = FileServing.datetimeSuffixFilename(filename);
      target = this.#uploadTarget(
        directory ? `${directory}/${resolved}` : resolved,
      );
    }
    return { directory, filename: resolved, filepath: target.absolute };
  }

  #validateUploadDirectory(directory: string): void {
    if (!directory) return;
    try {
      isValidNotePath(directory);
    } catch {
      throw new ValueError(`Invalid directory '${directory}'.`);
    }
  }

  #uploadTarget(relative: string) {
    try {
      const entry = this.fs.inspect(relative, "content");
      return {
        entry,
        absolute: entry?.absolute ??
          path.join(this.fs.root.canonical, relative),
      };
    } catch (error) {
      if (error instanceof VaultPathError) {
        throw new ValueError("Invalid upload path.");
      }
      throw error;
    }
  }

  /** Re-resolve only the disclosed name; never select another collision suffix. */
  revalidateCreate(
    prepared: { directory: string; filename: string; filepath: string },
  ): void {
    this.#validateUploadDirectory(prepared.directory);
    const relative = prepared.directory
      ? `${prepared.directory}/${prepared.filename}`
      : prepared.filename;
    const current = this.#uploadTarget(relative);
    if (current.absolute !== prepared.filepath) {
      throw new ValueError("Canonical upload destination changed.");
    }
    if (current.entry !== null) {
      throw new ValueError("Disclosed upload target is now occupied.");
    }
  }

  /** Effectful commit of a prepared upload. createNew: a name disclosed to
   * hooks is never silently re-adjusted here; a collision after preparation
   * surfaces as AlreadyExists for the gate to map to operation_conflict. */
  commitCreate(
    prepared: { directory: string; filename: string; filepath: string },
    body: Uint8Array,
  ): FileCreateResponse {
    this.effects.mkdirParents(prepared.filepath);
    logger.info(`Uploading to '${prepared.filepath}'`);
    this.effects.writeNew(prepared.filepath, body);
    const base = path.basename(prepared.filepath);
    return { filename: base, url: pyQuote(base) };
  }

  static validatedFilename(filename: string): string {
    const base = path.basename(filename ?? "");
    if (!base || base.startsWith(".")) {
      throw new ValueError(`Invalid filename '${base}'.`);
    }
    const ext = path.extname(base).toLowerCase();
    if (ext === MARKDOWN_EXT) {
      // Uploaded markdown becomes a note, so its stem must be a valid
      // note title - otherwise the note could never be opened.
      try {
        isValidNotePath(base.slice(0, -MARKDOWN_EXT.length));
      } catch (e) {
        throw new ValueError((e as Error).message);
      }
    }
    return base;
  }

  /** Python: `datetime.now(timezone.utc).strftime("%Y-%m-%dT%H-%M-%SZ")`. */
  static datetimeSuffixFilename(filename: string): string {
    const stamp = new Date().toISOString().slice(0, 19).replace(/:/g, "-");
    const ext = path.extname(filename);
    const name = filename.slice(0, filename.length - ext.length);
    return `${name}_${stamp}Z${ext}`;
  }
}
