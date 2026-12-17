// SPDX-License-Identifier: LGPL-3.0-only

/** ctx back-channel: plugin RPCs resolved against a concrete vault. Runs in
 * the HOST process; values cross to the worker via structured clone. */

import { isAbsolute } from "@std/path";
import type { Indexer } from "../state.ts";
import type { FileSystemNotes } from "../notes/file_system.ts";
import type { FileServing } from "../files/file_serving.ts";
import type { PluginActions } from "./actions.ts";
import type { RpcAuthority } from "./host.ts";
import {
  type ForeignVaultRoots,
  resolveReadGrant,
  snapshotForeignVaultRoots,
} from "./lifecycle.ts";
import { ReservedRoots } from "../hub/reserved_roots.ts";
import type { PluginManifest } from "./manifest.ts";
import { readExternalFileBytes } from "../hub/effects.ts";
import { guessType } from "../files/mimetypes.ts";
import {
  assertNoVaultGrantSymlinks,
  VaultFs,
  VaultRoot,
} from "../hub/vault_fs.ts";
import type { AuxiliaryFilesystem } from "./auxiliary_fs.ts";
import { FsError } from "./contracts.ts";
import { versionOf } from "../hub/merge.ts";
import type { MetadataProjection } from "../metadata/projection.ts";
import { metadataRead } from "../metadata/service.ts";

export interface PluginReads {
  readonly notes:
    & Pick<FileSystemNotes, "get" | "getPaths">
    & Partial<Pick<FileSystemNotes, "fs">>;
  readonly indexer: Pick<Indexer, "search" | "resolveAlias"> | null;
  readonly files: Pick<FileServing, "get">;
  pathPrefix(): string;
}

export function pluginRpc(
  reads: PluginReads,
  method: string,
  args: unknown[],
): Promise<unknown> {
  try {
    switch (method) {
      case "search": {
        return Promise.resolve(
          reads.indexer ? reads.indexer.search(args[0] as string) : [],
        );
      }
      case "readNote": {
        return Promise.resolve(reads.notes.get(args[0] as string));
      }
      case "listPaths": {
        return Promise.resolve(reads.notes.getPaths());
      }
      case "readFile": {
        const served = reads.files.get(args[0] as string);
        return Promise.resolve({
          mediaType: served.mediaType,
          body: served.body,
        });
      }
      case "pathPrefix": {
        return Promise.resolve(reads.pathPrefix());
      }
      case "resolvePath": {
        // Obsidian resolution order: exact title → basename match → alias.
        const target = (args[0] as string).trim();
        const titles = reads.notes.getPaths();
        if (titles.includes(target)) return Promise.resolve(target);
        const lower = target.toLowerCase();
        const matches = titles
          .filter((t) => t.split("/").pop()!.toLowerCase() === lower)
          .sort();
        if (matches.length > 0) return Promise.resolve(matches[0]);
        return Promise.resolve(reads.indexer?.resolveAlias(target) ?? target);
      }
      default:
        return Promise.reject(new Error(`unknown rpc method '${method}'`));
    }
  } catch (e) {
    return Promise.reject(e instanceof Error ? e : new Error(String(e)));
  }
}

/** `requestWrite(path, bytes, {base, onStale})`: only those two options. */
function writeOptions(value: unknown): Record<string, unknown> {
  if (value === undefined) return {};
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("requestWrite options must be an object");
  }
  const options = value as Record<string, unknown>;
  if (Object.keys(options).some((key) => key !== "base" && key !== "onStale")) {
    throw new Error("requestWrite accepts only base and onStale options");
  }
  return {
    ...(options.base === undefined ? {} : { base: options.base }),
    ...(options.onStale === undefined ? {} : { onStale: options.onStale }),
  };
}

export interface ServiceRpcDeps extends ReadRpcDeps {
  actions(): PluginActions | null;
  filesystem?: AuxiliaryFilesystem;
  metadata?: MetadataProjection;
}

interface ReadRpcDeps {
  vaultPath: string;
  statePath: string;
  reservedRoots?: ReservedRoots;
  foreignVaultRoots?: ForeignVaultRoots;
  reads?: PluginReads;
  mediatedRender?: boolean;
  managedFs?(): VaultFs;
}
const readMethods = new Set([
  "search",
  "readNote",
  "listPaths",
  "readFile",
  "files.read",
  "pathPrefix",
  "resolvePath",
]);
/** Shared result projection; exact → basename → alias ordering holds within eligible notes. */
function projectedRead(
  deps: ReadRpcDeps,
  manifest: PluginManifest,
  method: string,
  args: unknown[],
  role: "render" | "service",
): unknown {
  const foreignVaultRoots = snapshotForeignVaultRoots(deps.foreignVaultRoots);
  const resolve = (target: string) =>
    resolveReadGrant(
      manifest,
      deps.vaultPath,
      deps.reservedRoots ?? deps.statePath,
      target,
      foreignVaultRoots,
    );
  const eligible = (note: string) => resolve(note + ".md") !== null;
  const check = (target: string) => {
    const resolved = resolve(target);
    if (resolved === null) {
      throw new Error("path is outside the plugin's declared read grants");
    }
    return resolved;
  };
  const reads = () => {
    if (!deps.reads) throw new Error("Vault read adapters are unavailable");
    return deps.reads;
  };
  switch (method) {
    case "search":
      return (reads().indexer?.search(args[0] as string) ?? []).filter((
        entry,
      ) => eligible(entry.path));
    case "readNote":
      check((args[0] as string) + ".md");
      return reads().notes.get(args[0] as string);
    case "listPaths":
      return reads().notes.getPaths().filter(eligible);
    case "readFile":
    case "files.read": {
      const requested = args[0] as string;
      const resolved = check(requested);
      if (
        role === "service" ||
        (deps.mediatedRender && isAbsolute(requested))
      ) {
        const fs = deps.managedFs!();
        assertNoVaultGrantSymlinks(
          fs.root.configured,
          fs.root.canonical,
          requested,
          resolved,
        );
        return readManagedFile(fs, resolved);
      }
      const served = reads().files.get(args[0] as string);
      return {
        mediaType: served.mediaType,
        body: served.body,
        version: versionOf(served.body),
      };
    }
    case "pathPrefix":
      return reads().pathPrefix();
    case "resolvePath": {
      const target = (args[0] as string).trim(),
        titles = reads().notes.getPaths().filter(eligible);
      if (titles.includes(target)) return target;
      const lower = target.toLowerCase();
      const matches = titles.filter((title) =>
        title.split("/").pop()!.toLowerCase() === lower
      ).sort();
      if (matches.length) return matches[0];
      return reads().indexer?.resolveAlias(target, eligible) ?? target;
    }
    default:
      throw new Error(`unknown rpc method '${method}'`);
  }
}

function readManagedFile(fs: VaultFs, target: string) {
  const relative = fs.root.relativePath(target);
  const body = relative === null
    ? readExternalFileBytes(target)
    : fs.readBytes(relative, {}, "tracked").bytes;
  if (!body) throw new Deno.errors.NotFound("Plugin file not found");
  return {
    mediaType: guessType(target) ?? "application/octet-stream",
    body,
    version: versionOf(body),
  };
}

/** The owning manager binds roots before any renderer is constructed. */
export function renderPluginRpc(deps: ReadRpcDeps) {
  deps = captureReads(deps);
  return (
    manifest: PluginManifest,
    method: string,
    args: unknown[],
  ): Promise<unknown> => {
    try {
      return Promise.resolve(
        projectedRead(deps, manifest, method, args, "render"),
      );
    } catch (error) {
      return Promise.reject(
        error instanceof Error ? error : new Error(String(error)),
      );
    }
  };
}

function captureReads<T extends ReadRpcDeps>(deps: T): T {
  let fs = deps.reads?.notes.fs;
  return Object.freeze({
    ...deps,
    reads: deps.reads && Object.freeze({ ...deps.reads }),
    managedFs: () =>
      fs ??= new VaultFs(
        new VaultRoot(
          deps.vaultPath,
          deps.reservedRoots ?? ReservedRoots.fromStatePath(deps.statePath),
        ),
      ),
  });
}

/** Grant-checked service-worker facade. The host binds plugin identity and
 * generation; caller-supplied IDs can never select another namespace.
 * Read grants are checked on RESULTS (paths, snippets, file bodies), not
 * only raw file calls. Credentials never enter these payloads. */
export function servicePluginRpc(
  deps: ServiceRpcDeps,
): (
  manifest: PluginManifest,
  method: string,
  args: unknown[],
  authority: RpcAuthority,
) => Promise<unknown> {
  deps = captureReads(deps);
  return (manifest, method, args, authority): Promise<unknown> => {
    try {
      if (method === "metadata.get" || method === "metadata.query") {
        if (!deps.metadata) throw new Error("metadata unavailable");
        const prepare = () =>
          metadataRead(
            deps.metadata!,
            manifest,
            method,
            args,
            authority.current,
            deps.foreignVaultRoots,
          );
        if (authority.disclose && authority.prepareDisclosure) {
          authority.disclose(authority.prepareDisclosure(prepare));
          return Promise.resolve(null);
        }
        return Promise.resolve(prepare());
      }
      if (method.startsWith("fs.")) {
        if (!deps.filesystem) throw new FsError("fs_denied");
        return deps.filesystem.rpc(manifest, method, args, authority);
      }
      if (readMethods.has(method)) {
        return Promise.resolve(
          projectedRead(deps, manifest, method, args, "service"),
        );
      }
      switch (method) {
        case "actions.request": {
          const actions = deps.actions();
          if (!actions) throw new Error("action queue unavailable");
          return Promise.resolve(
            actions.request(manifest, args[0] as string, args[1], {
              pluginId: manifest.id,
              generation: authority.generation,
              causalParent: authority.causal?.parentId,
              causalDepth: authority.causal?.depth ?? 0,
              current: authority.generationCurrent,
              generationCurrent: authority.generationCurrent,
              viewer: authority.viewer,
              retain: authority.retain,
              release: authority.release,
              generationRetired: authority.generationRetired,
            }),
          );
        }
        case "files.requestWrite": {
          const actions = deps.actions();
          if (!actions) throw new Error("action queue unavailable");
          return Promise.resolve(
            actions.request(manifest, "file-write", {
              ...writeOptions(args[2]),
              path: args[0],
              bytes: args[1],
            }, {
              pluginId: manifest.id,
              generation: authority.generation,
              causalParent: authority.causal?.parentId,
              causalDepth: authority.causal?.depth ?? 0,
              current: authority.generationCurrent,
              generationCurrent: authority.generationCurrent,
              viewer: authority.viewer,
              retain: authority.retain,
              release: authority.release,
              generationRetired: authority.generationRetired,
            }),
          );
        }
        case "actions.result": {
          const actions = deps.actions();
          if (!actions) throw new Error("action queue unavailable");
          return Promise.resolve(
            actions.result(
              manifest.id,
              authority.generation,
              args[0] as string,
            ),
          );
        }
        default:
          return Promise.reject(new Error(`unknown rpc method '${method}'`));
      }
    } catch (e) {
      return Promise.reject(e instanceof Error ? e : new Error(String(e)));
    }
  };
}
