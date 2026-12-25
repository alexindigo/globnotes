// SPDX-License-Identifier: LGPL-3.0-only
/** Shared types, limits and the one error of the read-only git reader. */

export type ObjectFormat = "sha1" | "sha256";
export type ObjectType = "commit" | "tree" | "blob" | "tag";

export interface GitObject {
  readonly type: ObjectType;
  readonly data: Uint8Array;
}

export type GitReaderErrorCode =
  /** The address is not a plain http(s) repository address. */
  | "address"
  /** A redirect the policy does not allow. */
  | "redirect"
  /** Connection failure or an HTTP status other than 200. */
  | "http"
  /** The address answers, but not as a git server. */
  | "not-git"
  /** A git feature this reader does not have. */
  | "unsupported"
  /** The server declined the request and said why. */
  | "refused"
  /** The requested commit is not offered by the server. */
  | "commit-unavailable"
  /** HEAD names no commit, and no other was asked for. */
  | "empty"
  /** The answer breaks the git protocol. */
  | "protocol"
  /** A pack or an object in it is damaged or malformed. */
  | "bad-object"
  /** One of the limits was reached. */
  | "limit"
  /** A name or file type that must not reach a file system. */
  | "unsafe-path"
  /** No such file or folder in this commit. */
  | "not-found";

export class GitReaderError extends Error {
  override readonly name = "GitReaderError";
  constructor(
    readonly code: GitReaderErrorCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

export interface Limits {
  /** Bytes of answers received, for everything one Repository does. */
  readonly downloadBytes: number;
  /** Unpacked bytes, for everything one Repository does, deltas included. */
  readonly unpackedBytes: number;
  /** One capability or reference listing. */
  readonly listingBytes: number;
  /** One unpacked object. */
  readonly objectBytes: number;
  /** Objects received, for everything one Repository does. */
  readonly objects: number;
  /** Deltas applied on top of each other for one object. */
  readonly deltaDepth: number;
  /** Files in one requested folder. */
  readonly files: number;
  /** Files and folders visited while listing one requested folder. */
  readonly entries: number;
  /** Folders inside each other, counted from the repository root. */
  readonly depth: number;
  /** One path from the repository root, in UTF-8 bytes. */
  readonly pathBytes: number;
  readonly redirects: number;
}

export const DEFAULT_LIMITS: Limits = Object.freeze({
  downloadBytes: 16 * 1024 * 1024,
  unpackedBytes: 64 * 1024 * 1024,
  listingBytes: 1024 * 1024,
  objectBytes: 10 * 1024 * 1024,
  objects: 50_000,
  deltaDepth: 50,
  files: 2_000,
  entries: 5_000,
  depth: 10,
  pathBytes: 512,
  redirects: 3,
});

export interface OpenOptions {
  /** Read this commit instead of the one HEAD names now. */
  readonly commit?: string;
  readonly limits?: Partial<Limits>;
  /** Cancels opening. There is no built-in time limit: set one here. */
  readonly signal?: AbortSignal;
  readonly userAgent?: string;
}

export interface FileEntry {
  /** Path below the listed folder, with `/` between names. */
  readonly path: string;
  /** Git's id of the content. */
  readonly id: string;
  readonly executable: boolean;
}

export interface RepositoryFile extends FileEntry {
  readonly data: Uint8Array;
}

/** One commit of a repository. Every read comes from this commit. */
export interface Repository {
  /** The address after any redirect. */
  readonly url: string;
  readonly commit: string;
  readonly format: ObjectFormat;
  readFile(path: string, signal?: AbortSignal): Promise<Uint8Array>;
  /** Every file below the folder, sorted by path. Use "" for the root. */
  listFolder(path: string, signal?: AbortSignal): Promise<readonly FileEntry[]>;
  /** The same files with their content. Nothing is returned unless all are. */
  readFolder(
    path: string,
    signal?: AbortSignal,
  ): Promise<readonly RepositoryFile[]>;
}
