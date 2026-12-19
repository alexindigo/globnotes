// SPDX-License-Identifier: LGPL-3.0-only

/**
 * Direct-handler fixture state. Production uses Pathfinder's instance and
 * request context and does not initialize these bindings.
 */

import type { InstanceIdentity } from "./auth/instance.ts";
import { OperationError } from "./plugins/errors.ts";
import type { GlobalConfig } from "./config.ts";
import type { FileServing } from "./files/file_serving.ts";
import type { McpEndpoint } from "./mcp/endpoint.ts";
import type { FileSystemNotes } from "./notes/file_system.ts";
import type {
  SearchPage,
  SearchQuery,
  SearchResult,
  TagPage,
} from "./notes/models.ts";
import type { NoteOperations } from "./notes/operations.ts";
import type { PluginActions } from "./plugins/actions.ts";
import type { PluginDataStore } from "./plugins/data.ts";
import type { PluginEndpoints } from "./plugins/endpoints.ts";
import type { PluginLifecycle } from "./plugins/lifecycle.ts";
import type { PluginManager } from "./plugins/manager.ts";
import type { PluginNetworkRequests } from "./plugins/network_requests.ts";
import type { AppVersion } from "./version.ts";
import type { VaultHub } from "./hub/hub.ts";
import type { DriverSupervisor } from "./hub/drivers/supervisor.ts";
import type { MetadataProjection } from "./metadata/projection.ts";

export interface IndexSyncOptions {
  /** Ignore an unchanged mtime after a rolled-back projection. */
  force?: boolean;
  /** Retirement fence supplied by the admitting owner, not by joiners. */
  isActive?: () => boolean;
}

export interface IndexSyncResult {
  /** Projection succeeded; durable erasure may still need an independent retry. */
  completed: boolean;
  /** Extensionless identities whose individual projection failed. */
  failedPaths: string[];
  interrupted: boolean;
  /** Inventory, outer transaction, or publication failure. */
  error?: unknown;
}

/** Implemented by the FTS5 commit; unset until then (storage still works,
 * index hooks are simply skipped). */
export interface Indexer {
  /** Production index owners group a committed hub batch's erasure work. */
  batch?(work: () => void): void;
  reindexNote(path: string): void;
  deleteFromIndex(path: string): void;
  search(
    term: string,
    sort?: string,
    order?: string,
    limit?: number,
    nested?: boolean,
    folder?: string,
    offset?: number,
  ): SearchResult[];
  /** One page of a search, windowed by the index, with the exact number
   * of all its results. */
  searchPage(term: string, query?: SearchQuery): SearchPage;
  getTags(): string[];
  /** One page of the sorted tag list, with the number of all tags. */
  tagsPage(offset?: number, limit?: number): TagPage;
  /** Display titles for a batch of paths (path + ".md" keys). */
  titlesFor(filenames: string[]): Record<string, string>;
  /** Display metadata (title + aliases) for a batch of bare note paths. */
  noteMetaFor(
    paths: string[],
  ): Record<string, { title: string; aliases: string[] }>;
  /** Resolve a front-matter alias to a note path, or null. */
  resolveAlias(
    target: string,
    eligible?: (path: string) => boolean,
  ): string | null;
  readonly indexStatus: {
    syncing: boolean;
    initial: boolean;
    done: number;
    total: number;
    /** Failed initial additions, never counted in done. */
    failed?: number;
  };
  startBackgroundSync(options?: IndexSyncOptions): Promise<IndexSyncResult>;
}

export interface ServerState {
  config: GlobalConfig;
  identity: InstanceIdentity | null;
  notes: FileSystemNotes;
  indexer: Indexer | null;
  hub: VaultHub | null;
  drivers: DriverSupervisor | null;
  metadata: MetadataProjection | null;
  files: FileServing;
  /** Plugin manager; null only in unit tests that never start one. */
  plugins: PluginManager | null;
  /** Access-policy epochs + commit gate + managed-write signatures. */
  lifecycle: PluginLifecycle | null;
  /** Async guarded mutation facade; null only in storage-level unit tests. */
  operations: NoteOperations | null;
  /** Deferred plugin action queue with correlated receipts. */
  actions: PluginActions | null;
  /** Host-committed plugin settings/data persistence (HTTP control API). */
  pluginData: PluginDataStore | null;
  /** Sandbox endpoint router (compiled from worker-reported descriptors). */
  pluginEndpoints: PluginEndpoints | null;
  /** Host-owned server permission requests and operator approvals. */
  pluginNetwork: PluginNetworkRequests | null;
  /** Release identity read once at startup; null only in unit tests that
   * never start the server. */
  version: AppVersion | null;
  /** The MCP endpoint (server/mcp/); null when GLOBNOTES_MCP_ENABLED=false
   * and in unit tests that never start one. */
  mcp: McpEndpoint | null;
}

// Direct handler fixtures fill the required stores before invoking handlers.
export const state: ServerState = {
  identity: null,
  lifecycle: null,
  operations: null,
  actions: null,
  pluginData: null,
  pluginEndpoints: null,
  pluginNetwork: null,
  version: null,
  hub: null,
  drivers: null,
  metadata: null,
  mcp: null,
} as ServerState;

export function routeFixture(): ServerState {
  if (!state.config) throw new Error("Request has no installed route fixture.");
  return state;
}

export function initState(
  config: GlobalConfig,
  identity: InstanceIdentity | null,
  notes: FileSystemNotes,
  indexer: Indexer | null,
  files: FileServing,
  plugins: PluginManager | null = null,
  hub: VaultHub | null = null,
): void {
  state.config = config;
  state.identity = identity;
  state.notes = notes;
  state.indexer = indexer;
  state.files = files;
  state.plugins = plugins;
  state.hub = hub;
  plugins?.bindRenderReads({
    notes,
    indexer,
    files,
    pathPrefix: () => config.pathPrefix,
  });
  state.drivers = null;
  state.metadata = null;
  const lifecycle = identity?.composition.lifecycle ?? null;
  state.lifecycle = lifecycle;
  state.operations = null;
  state.actions = null;
  state.pluginData = null;
  state.pluginEndpoints = null;
  state.pluginNetwork = null;
  state.version = null;
  state.mcp = null;
  identity?.bindActive((operationId) => {
    if (
      state.identity !== identity || state.config !== config ||
      state.lifecycle !== lifecycle
    ) {
      throw new OperationError(
        409,
        "operation_conflict",
        "Active account or vault owners changed while this operation was pending.",
        { operationId },
      );
    }
  });
}
