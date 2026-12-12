// SPDX-License-Identifier: LGPL-3.0-only
import {
  containsDirectoryPath,
  inspectOwnership,
  requireOwnedPath,
} from "../vaults/roots.ts";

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
import {
  isValidNotePath,
  resolveInRoot,
  resolveReadableInRoot,
} from "../helpers.ts";
import { logger } from "../logger.ts";
import { guessType } from "./mimetypes.ts";
import { VaultEffects } from "../hub/effects.ts";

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

  constructor(
    storagePath: string,
    effects: VaultEffects = new VaultEffects(storagePath),
  ) {
    this.storagePath = storagePath;
    this.effects = effects;
    try {
      if (!Deno.statSync(this.storagePath).isDirectory) {
        throw new Error("not a directory");
      }
    } catch {
      throw new NotADirectoryError(
        `'${this.storagePath}' is not a valid directory.`,
      );
    }
  }

  get(relPath: string, assertCurrent: () => void = () => {}): ServedFile {
    assertCurrent();
    // Hidden files and directories are none of the app's business.
    if (relPath.split("/").some((s) => s.startsWith("."))) {
      throw new FileNotFoundError(`'${relPath}' not found.`);
    }
    let filepath: string;
    try {
      // Existing vault files share the notes' readable-name containment rule.
      filepath = resolveReadableInRoot(
        this.storagePath,
        relPath,
        this.effects.ownership && containsDirectoryPath,
      );
    } catch {
      throw new ValueError(`'${relPath}' resolves outside the root directory`);
    }
    const ownership = this.effects.ownership?.capture();
    requireOwnedPath(
      inspectOwnership(
        this.effects.ownership,
        path.join(this.storagePath, relPath),
      ),
      () => {
        throw new FileNotFoundError(`'${relPath}' not found.`);
      },
    );
    try {
      if (!Deno.statSync(filepath).isFile) {
        throw new Error("not a file");
      }
    } catch {
      throw new FileNotFoundError(`'${relPath}' not found.`);
    }
    const ext = path.extname(filepath).toLowerCase();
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
      mediaType = guessType(filepath) ?? "application/octet-stream";
      // Starlette appends charset to text/* types.
      if (mediaType.startsWith("text/")) mediaType += "; charset=utf-8";
    }
    if (!INLINE_EXTENSIONS.has(ext) && !TEXT_EXTENSIONS.has(ext)) {
      // Forced download.
      downloadName = path.basename(filepath);
    }
    const body = Deno.readFileSync(filepath);
    assertCurrent();
    ownership?.assertCurrent();
    this.effects.ownership?.assert(path.join(this.storagePath, relPath));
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
  ): {
    directory: string;
    filename: string;
    filepath: string;
    ownership?: { assertCurrent(): void };
  } {
    const targetDir = this.resolveCreateDirectory(directory);
    const filename = FileServing.validatedFilename(rawFilename);
    let filepath = path.join(targetDir, filename);
    this.effects.ownership?.assert(filepath);
    let resolved = filename;
    try {
      if (Deno.statSync(filepath).isFile) {
        resolved = FileServing.datetimeSuffixFilename(filename);
        filepath = path.join(targetDir, resolved);
      }
    } catch {
      // Path doesn't exist yet — fine.
    }
    this.effects.ownership?.assert(filepath);
    return {
      directory,
      filename: resolved,
      filepath,
      ...(this.effects.ownership &&
        { ownership: this.effects.ownership.capture() }),
    };
  }

  private resolveCreateDirectory(directory: string): string {
    try {
      const target = directory
        ? resolveInRoot(
          this.storagePath,
          directory,
          this.effects.ownership && containsDirectoryPath,
        )
        : Deno.realPathSync(this.storagePath);
      this.effects.ownership?.assert(path.join(this.storagePath, directory));
      return target;
    } catch {
      throw new ValueError(`Invalid directory '${directory}'.`);
    }
  }

  /** Re-resolve only the disclosed name; never select another collision suffix. */
  revalidateCreate(
    prepared: ReturnType<FileServing["prepareCreate"]>,
  ): void {
    prepared.ownership?.assertCurrent();
    const current = path.join(
      this.resolveCreateDirectory(prepared.directory),
      prepared.filename,
    );
    if (current !== prepared.filepath) {
      throw new ValueError("Canonical upload destination changed.");
    }
    this.effects.ownership?.assert(current);
    try {
      Deno.lstatSync(current);
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) return;
      throw error;
    }
    throw new ValueError("Disclosed upload target is now occupied.");
  }

  /** Effectful commit of a prepared upload. createNew: a name disclosed to
   * hooks is never silently re-adjusted here; a collision after preparation
   * surfaces as AlreadyExists for the gate to map to operation_conflict. */
  commitCreate(
    prepared: ReturnType<FileServing["prepareCreate"]>,
    body: Uint8Array,
  ): FileCreateResponse {
    if (this.effects.ownership) this.revalidateCreate(prepared);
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
