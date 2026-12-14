// SPDX-License-Identifier: LGPL-3.0-only

/**
 * The vault as the MCP tools see it: the adapter between server/mcp/ and the
 * domain. Tools call these methods, never HTTP; `createMcpVault` binds the
 * cooperating storage and operation owners before any request work can wait.
 * Listings are paged by the storage and index layer (the contract the REST
 * API uses too), so a tool never loads a whole result list to show a page.
 * Every write goes through NoteOperations, the only application mutation
 * entry point, with the caller's API authority (origin "api" and the lease
 * captured from the HTTP request), so plugin guards, facts, locks and the
 * index apply exactly as for the REST API.
 */

import { type FolderPage, folderPage } from "../notes/folder_level.ts";
import type {
  Note,
  NoteCreate,
  NoteUpdate,
  SearchPage,
  SearchQuery,
  TagPage,
} from "../notes/models.ts";
import type { NoteExpectation } from "../notes/expectation.ts";
import type { NoteMutationLease } from "../plugins/lifecycle.ts";
import { type ServerState, state } from "../state.ts";

export type SearchSort = "score" | "path" | "last_modified";

export interface McpVault {
  getNote(path: string): Note;
  /** Entries offset to offset + limit of one folder level. */
  listFolder(path: string, offset: number, limit: number): FolderPage;
  /** One page of a search and the number of all its results. */
  search(term: string, query: SearchQuery): SearchPage;
  /** One page of the sorted tag list and the number of all tags. */
  tags(offset: number, limit: number): TagPage;
  createNote(data: NoteCreate, lease: NoteMutationLease): Promise<Note>;
  /** `expect` is the stale-write guard, checked under the note lock. */
  updateNote(
    path: string,
    data: NoteUpdate,
    fileRefs: string,
    lease: NoteMutationLease,
    expect?: NoteExpectation,
  ): Promise<Note>;
  deleteNote(
    path: string,
    lease: NoteMutationLease,
    expect?: NoteExpectation,
  ): Promise<void>;
}

/** Raised when the search index is unavailable (never in a running server). */
export class IndexUnavailableError extends Error {
  constructor() {
    super("The search index is unavailable.");
    this.name = "IndexUnavailableError";
  }
}

export function createMcpVault(
  source: Pick<ServerState, "notes" | "indexer" | "operations">,
): McpVault {
  const { notes, indexer, operations } = source;
  const writers = () => {
    if (!operations) throw new Error("Note operations are unavailable.");
    return operations;
  };
  const vault: McpVault = {
    getNote: (path) => notes.get(path),
    listFolder: (path, offset, limit) =>
      folderPage(path, offset, limit, { notes, indexer }),
    search: (term, query) => {
      if (!indexer) throw new IndexUnavailableError();
      return indexer.searchPage(term, query);
    },
    tags: (offset, limit) =>
      indexer?.tagsPage(offset, limit) ?? { total: 0, tags: [] },
    createNote: (data, lease) =>
      writers().createNote(data, { origin: "api", lease }),
    updateNote: (path, data, fileRefs, lease, expect) =>
      writers().updateNote(
        path,
        data,
        fileRefs,
        { origin: "api", lease },
        undefined,
        undefined,
        expect,
      ),
    deleteNote: (path, lease, expect) =>
      writers().deleteNote(
        path,
        { origin: "api", lease },
        undefined,
        undefined,
        expect,
      ),
  };
  return Object.freeze(vault);
}

/** Compatibility for tests of the original singleton adapter. */
export const stateVault: McpVault = {
  getNote: (...args) => createMcpVault(state).getNote(...args),
  listFolder: (...args) => createMcpVault(state).listFolder(...args),
  search: (...args) => createMcpVault(state).search(...args),
  tags: (...args) => createMcpVault(state).tags(...args),
  createNote: (...args) => createMcpVault(state).createNote(...args),
  updateNote: (...args) => createMcpVault(state).updateNote(...args),
  deleteNote: (...args) => createMcpVault(state).deleteNote(...args),
};
