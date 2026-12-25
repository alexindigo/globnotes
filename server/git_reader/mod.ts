// SPDX-License-Identifier: LGPL-3.0-only
/**
 * Reads one commit of a public git repository over HTTP, without git. Needs
 * only network permission.
 */

export { DEFAULT_LIMITS, GitReaderError } from "./contract.ts";
export type {
  FileEntry,
  GitReaderErrorCode,
  Limits,
  ObjectFormat,
  OpenOptions,
  Repository,
  RepositoryFile,
} from "./contract.ts";
export { openRepository } from "./repository.ts";
