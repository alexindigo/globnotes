// SPDX-License-Identifier: LGPL-3.0-only

/** Strict manifest discovery. Entries are optional contributions of one plugin. */
import * as path from "@std/path";
import {
  HOOK_NAMES,
  type HookName,
  pluginId,
  record,
  type SettingsPage,
  text,
  uniqueStrings,
} from "./contracts.ts";
import {
  validateSettingsPages,
  validateSettingsVisibility,
} from "./settings.ts";
import {
  DRIVER_API_VERSION,
  type DriverCapabilities,
  type DriverSecretDeclaration,
  validateDriverCapabilities,
} from "./driver_contract.ts";
import {
  canonicalScopes,
  type PermissionDeclaration,
} from "./network_contracts.ts";
import { delegableScopes, denoScopes } from "./network_permissions.ts";

export const STYLE_SHEET = "styles.css";

export interface PluginCapabilities {
  filesystem?: { read: FilesystemGrant[]; write: FilesystemGrant[] };
  network: boolean | string[];
  /** Omission preserves legacy network-derived import intent, never consent. */
  imports?: boolean | string[];
  write: string[];
  read: string[];
}
export type FilesystemGrant = string | {
  settings: { page: string; key: string };
};
function filesystemGrants(
  value: unknown,
  settings: SettingsPage[],
): FilesystemGrant[] {
  if (!Array.isArray(value)) {
    throw new Error("filesystem grants must be an array");
  }
  return value.map((grant) => {
    if (typeof grant === "string") {
      if (!grant || grant.includes("\0") || grant === "/") {
        throw new Error("invalid filesystem root");
      }
      return grant;
    }
    const reference = record(grant, "filesystem settings reference");
    if (
      Object.keys(reference).length !== 1 ||
      !Object.hasOwn(reference, "settings")
    ) throw new Error("invalid filesystem settings reference");
    const field = record(reference.settings, "filesystem settings field");
    if (
      Object.keys(field).length !== 2 || typeof field.page !== "string" ||
      typeof field.key !== "string" || !Object.hasOwn(field, "page") ||
      !Object.hasOwn(field, "key")
    ) throw new Error("invalid filesystem settings field");
    const declaration = settings.find((page) => page.id === field.page)?.fields
      .find((candidate) => candidate.key === field.key);
    if (!declaration || declaration.type !== "folder") {
      throw new Error(
        "filesystem settings roots require the owning declared folder field",
      );
    }
    return { settings: { page: field.page, key: field.key } };
  });
}
export interface PluginManifest {
  id: string;
  name: string;
  version: string;
  author?: string;
  source?: string;
  license?: string;
  /** Absent when no legacy rendering entry exists. */
  entry?: string;
  clientEntry: string;
  hasClient: boolean;
  /** `styles.css` is served to every reader of the vault. */
  hasStyles: boolean;
  runtime: {
    server?: string;
    client?: string;
    /** The service's startup work may run again unattended. */
    restartSafe?: boolean;
  };
  driver?: DriverDeclaration;
  changes?: { apiVersion: 1 };
  hooks: HookName[];
  /** Captured displaced bytes delivered after the hub commits
   * (docs/plugin-api.md "Versioning"); `extensions` omitted = every file. */
  versioning?: { extensions?: string[] };
  settings: SettingsPage[];
  hasEndpoints: boolean;
  capabilities: PluginCapabilities;
  dir: string;
}

export interface DriverDeclaration {
  entry: string;
  apiVersion: 1;
  settings: SettingsPage["fields"];
  secrets: DriverSecretDeclaration[];
  capabilities: DriverCapabilities;
}

/** Reuse the declarative validator without creating a plugin settings page or
 * a filesystem grant. Driver values belong to a configured instance. */
export function driverSettingsPage(
  fields: SettingsPage["fields"],
): SettingsPage {
  return {
    id: "driver",
    label: "Sync",
    renderer: { kind: "declarative-v1", version: 1 },
    fields,
  };
}

function driverDeclaration(
  value: unknown,
  dir: string,
  source?: ManifestSource,
): DriverDeclaration | undefined {
  if (value === undefined) return undefined;
  const raw = record(value, "driver");
  if (
    Object.keys(raw).some((key) =>
      !["entry", "apiVersion", "settings", "secrets", "capabilities"].includes(
        key,
      )
    )
  ) {
    throw new Error("unsupported driver manifest property");
  }
  if (raw.apiVersion !== DRIVER_API_VERSION) {
    throw new Error("unsupported driver API version");
  }
  const entry = basename(raw.entry, "driver.entry");
  entryExists(dir, entry, true, source);
  const settings = validateSettingsPages([
    driverSettingsPage(
      (raw.settings === undefined ? [] : raw.settings) as SettingsPage[
        "fields"
      ],
    ),
  ])[0].fields;
  if (!Array.isArray(raw.secrets) || raw.secrets.length > 8) {
    throw new Error(
      "driver secrets must be an array of at most 8 declarations",
    );
  }
  const keys = new Set<string>();
  const secrets = raw.secrets.map((value) => {
    const secret = record(value, "driver secret");
    if (
      Object.keys(secret).some((key) =>
        !["key", "label", "description", "required", "visibleWhen"].includes(
          key,
        )
      ) ||
      typeof secret.key !== "string" ||
      !/^[a-z][a-z0-9_]{0,31}$/.test(secret.key) || keys.has(secret.key) ||
      (secret.description !== undefined &&
        typeof secret.description !== "string") ||
      (Object.hasOwn(secret, "required") &&
        typeof secret.required !== "boolean")
    ) {
      throw new Error("invalid driver secret declaration");
    }
    keys.add(secret.key);
    validateSettingsVisibility(
      secret.visibleWhen,
      new Map(settings.map((field) => [field.key, field])),
    );
    return {
      key: secret.key,
      label: text(secret.label, "driver secret label"),
      ...(secret.description === undefined
        ? {}
        : { description: secret.description as string }),
      ...(secret.required === undefined
        ? {}
        : { required: secret.required as boolean }),
      ...(secret.visibleWhen === undefined ? {} : {
        visibleWhen: secret
          .visibleWhen as DriverSecretDeclaration["visibleWhen"],
      }),
    };
  });
  return {
    entry,
    apiVersion: 1,
    settings,
    secrets,
    capabilities: validateDriverCapabilities(raw.capabilities),
  };
}

/** Resolve existing code below the plugin directory, including symlinks. */
export function pluginCodePath(dir: string, relative: string): string {
  const root = Deno.realPathSync(dir);
  const result = Deno.realPathSync(path.join(root, relative));
  const rel = path.relative(root, result);
  if (
    path.isAbsolute(rel) || rel === ".." ||
    rel.startsWith(`..${path.SEPARATOR}`)
  ) {
    throw new Error(`plugin code '${relative}' resolves outside its directory`);
  }
  return result;
}
function basename(value: unknown, label: string): string {
  const name = text(value, label);
  if (
    name === "." || name === ".." || name.startsWith(".") ||
    name.includes("/") || name.includes("\\") || name.includes("\0")
  ) {
    throw new Error(`${label} must be a basename module filename`);
  }
  if (!/\.(?:js|mjs|ts)$/.test(name)) {
    throw new Error(`${label} must be a module filename`);
  }
  return name;
}
function entryExists(
  dir: string,
  name: string,
  required: boolean,
  source?: ManifestSource,
): boolean {
  if (source) {
    if (source.files.has(name)) return true;
    if (required || source.directories.has(name)) {
      throw new Error(`entry '${name}' not found or not a file in ${dir}`);
    }
    return false;
  }
  try {
    const file = pluginCodePath(dir, name);
    if (!Deno.statSync(file).isFile) {
      throw new Error(`entry '${name}' is not a file`);
    }
    return true;
  } catch (error) {
    if (!required && error instanceof Deno.errors.NotFound) return false;
    if (error instanceof Deno.errors.NotFound) {
      throw new Error(`entry '${name}' not found in ${dir}`);
    }
    throw error;
  }
}
/** A folder with the name is not a style sheet, and is not served as one. */
function hasStyleSheet(dir: string, source?: ManifestSource): boolean {
  if (source) return source.files.has(STYLE_SHEET);
  try {
    return Deno.statSync(pluginCodePath(dir, STYLE_SHEET)).isFile;
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return false;
    throw error;
  }
}
function metadata(
  raw: Record<string, unknown>,
  key: string,
): string | undefined {
  if (raw[key] === undefined) return undefined;
  return text(raw[key], key);
}

export interface ManifestSource {
  manifestText?: string;
  files: ReadonlySet<string>;
  directories: ReadonlySet<string>;
}
export function readManifest(
  dir: string,
  source?: ManifestSource,
): PluginManifest {
  const manifestPath = source
    ? path.join(dir, "manifest.json")
    : pluginCodePath(dir, "manifest.json");
  let raw: Record<string, unknown>;
  try {
    raw = record(
      JSON.parse(
        source
          ? source.manifestText ?? ""
          : Deno.readTextFileSync(manifestPath),
      ),
      "manifest",
    );
  } catch (error) {
    throw new Error(
      `cannot read manifest at ${manifestPath}: ${
        error instanceof Error ? error.message : "invalid JSON"
      }`,
    );
  }
  const id = pluginId(raw.id);
  const dirName = path.basename(dir);
  if (id !== dirName) {
    throw new Error(
      `manifest id '${id}' does not match directory name '${dirName}'`,
    );
  }
  const renderName = basename(
    raw.entry === undefined ? "main.js" : raw.entry,
    "entry",
  );
  const entry = entryExists(dir, renderName, raw.entry !== undefined, source)
    ? renderName
    : undefined;
  const client = raw.client === undefined ? {} : record(raw.client, "client");
  if (Object.keys(client).some((key) => key !== "entry")) {
    throw new Error("unsupported client manifest property");
  }
  const clientEntry = basename(
    client.entry === undefined ? "client.js" : client.entry,
    "client entry",
  );
  const hasClient = entryExists(
    dir,
    clientEntry,
    client.entry !== undefined,
    source,
  );
  const runtimeInput = raw.runtime === undefined
    ? {}
    : record(raw.runtime, "runtime");
  if (
    Object.keys(runtimeInput).some((key) =>
      !["server", "client", "restartSafe"].includes(key)
    )
  ) throw new Error("unsupported runtime manifest property");
  const runtime: PluginManifest["runtime"] = {};
  for (const role of ["server", "client"] as const) {
    if (runtimeInput[role] !== undefined) {
      const name = basename(runtimeInput[role], `runtime.${role}`);
      entryExists(dir, name, true, source);
      runtime[role] = name;
    }
  }
  if (runtimeInput.restartSafe !== undefined) {
    if (typeof runtimeInput.restartSafe !== "boolean") {
      throw new Error("runtime.restartSafe must be true or false");
    }
    if (!runtime.server) {
      throw new Error("runtime.restartSafe requires runtime.server");
    }
    runtime.restartSafe = runtimeInput.restartSafe;
  }
  if (runtime.server && runtime.server === entry) {
    throw new Error("server runtime and rendering entries must be distinct");
  }
  if (runtime.client && hasClient && runtime.client === clientEntry) {
    throw new Error("browser runtime and editor entries must be distinct");
  }
  const hooks = uniqueStrings(
    raw.hooks === undefined ? [] : raw.hooks,
    "hooks",
  );
  if (hooks.some((name) => !HOOK_NAMES.includes(name as HookName))) {
    throw new Error("unsupported server hook name");
  }
  if (hooks.length && !runtime.server) {
    throw new Error("declared server hooks require runtime.server");
  }
  const versioning = versioningDeclaration(raw.versioning);
  if (versioning && !runtime.server) {
    throw new Error("versioning requires runtime.server");
  }
  const settings = validateSettingsPages(raw.settings);
  let changes: PluginManifest["changes"];
  if (raw.changes !== undefined) {
    const declaration = record(raw.changes, "changes");
    if (
      Object.keys(declaration).length !== 1 || declaration.apiVersion !== 1 ||
      !runtime.server
    ) throw new Error("changes requires apiVersion 1 and runtime.server");
    changes = { apiVersion: 1 };
  }
  const driver = driverDeclaration(raw.driver, dir, source);
  const caps = raw.capabilities === undefined
    ? {}
    : record(raw.capabilities, "capabilities");
  if (
    Object.keys(caps).some((key) =>
      !["network", "imports", "read", "write", "filesystem"].includes(key)
    )
  ) throw new Error("unsupported capability");
  const network = caps.network === undefined ? false : caps.network;
  if (typeof network !== "boolean") {
    uniqueStrings(network, "network capability");
  }
  const requestedNetwork = canonicalScopes(network);
  if (caps.imports !== undefined && typeof caps.imports !== "boolean") {
    uniqueStrings(caps.imports, "imports capability");
  }
  const requestedImports = caps.imports === undefined
    ? undefined
    : canonicalScopes(caps.imports);
  const capabilities: PluginCapabilities = {
    network: typeof network === "boolean"
      ? network
      : requestedNetwork.flatMap((scope) =>
        scope.type === "host" ? [scope.authority] : []
      ),
    ...(requestedImports === undefined ? {} : {
      imports: typeof caps.imports === "boolean"
        ? caps.imports
        : requestedImports.flatMap((scope) =>
          scope.type === "host" ? [scope.authority] : []
        ),
    }),
    read: uniqueStrings(
      caps.read === undefined ? ["vault"] : caps.read,
      "read capability",
    ),
    write: uniqueStrings(
      caps.write === undefined ? [] : caps.write,
      "write capability",
    ),
  };
  if (caps.filesystem !== undefined) {
    const filesystem = record(caps.filesystem, "filesystem capability");
    if (
      Object.keys(filesystem).some((key) => key !== "read" && key !== "write")
    ) throw new Error("unsupported filesystem capability");
    capabilities.filesystem = {
      read: filesystemGrants(filesystem.read ?? [], settings),
      write: filesystemGrants(filesystem.write ?? [], settings),
    };
  }
  let hasEndpoints = false;
  if (source) {
    if (source.files.has("endpoints")) {
      throw new Error("endpoints must be a directory");
    }
    hasEndpoints = source.directories.has("endpoints");
  } else {try {
      const endpointDir = pluginCodePath(dir, "endpoints");
      if (!Deno.statSync(endpointDir).isDirectory) {
        throw new Error("endpoints must be a directory");
      }
      hasEndpoints = true;
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }}
  if (
    !entry && !hasClient && !runtime.server && !runtime.client &&
    !settings.length && !hasEndpoints && !driver
  ) {
    throw new Error(
      "plugin has no contributions (no default entry or optional contribution)",
    );
  }
  return {
    id,
    name: metadata(raw, "name") ?? id,
    version: metadata(raw, "version") ?? "0.0.0",
    author: metadata(raw, "author"),
    source: metadata(raw, "source"),
    license: metadata(raw, "license"),
    entry,
    clientEntry,
    hasClient,
    hasStyles: hasStyleSheet(dir, source),
    runtime,
    ...(driver ? { driver } : {}),
    ...(changes ? { changes } : {}),
    hooks: hooks as HookName[],
    ...(versioning ? { versioning } : {}),
    settings,
    hasEndpoints,
    capabilities,
    dir,
  };
}

function existingSharedDir(shared: string): string | null {
  try {
    if (Deno.statSync(shared).isDirectory) return Deno.realPathSync(shared);
  } catch { /* No shared code directory for this plugin. */ }
  return null;
}

/** Legacy direct reads/writes remain compatibility authority; services use RPC. */
export function workerPermissions(
  manifest: PluginManifest,
  vaultPath: string,
  options: {
    role?: "render" | "service" | "driver";
    writable?: boolean;
    effective?: PermissionDeclaration;
    mediatedRender?: boolean;
  } = {},
): Deno.PermissionOptions {
  const resolvePaths = (values: string[]) =>
    values.map((p) => p === "vault" ? vaultPath : path.resolve(vaultPath, p));
  const service = options.role === "service" || options.role === "driver";
  const shared = service || options.mediatedRender
    ? existingSharedDir(
      path.resolve(
        path.dirname(path.fromFileUrl(import.meta.url)),
        "../../shared",
      ),
    )
    : existingSharedDir(path.resolve(manifest.dir, "../../shared"));
  return {
    // No host approval service means no delegated network or import authority.
    // Query again at actual construction; stale/unavailable parent rights never escalate.
    net: denoScopes(
      delegableScopes("network", options.effective?.network ?? []),
    ),
    import: denoScopes(
      delegableScopes("imports", options.effective?.imports ?? []),
    ),
    read: [
      ...new Set([
        manifest.dir,
        ...(service || options.mediatedRender
          ? []
          : resolvePaths(manifest.capabilities.read)),
        ...(shared ? [shared] : []),
      ]),
    ],
    // Plugin contract 2: no Worker writes files directly; writes go through
    // the hub gate (ctx.actions, ctx.files.requestWrite, ctx.fs).
    write: false,
    env: false,
    ffi: false,
    run: false,
    sys: false,
  } as unknown as Deno.PermissionOptions;
}

function versioningDeclaration(
  value: unknown,
): PluginManifest["versioning"] {
  if (value === undefined) return undefined;
  const declaration = record(value, "versioning");
  if (Object.keys(declaration).some((key) => key !== "extensions")) {
    throw new Error("unsupported versioning manifest property");
  }
  if (declaration.extensions === undefined) return {};
  const extensions = uniqueStrings(
    declaration.extensions,
    "versioning extensions",
  );
  if (extensions.some((ext) => !/^\.[a-z0-9][a-z0-9._-]*$/.test(ext))) {
    throw new Error("versioning extensions must be lowercase, like '.md'");
  }
  return { extensions };
}

export function discoverPluginDirs(root: string): string[] {
  try {
    const dirs: string[] = [];
    for (const entry of Deno.readDirSync(root)) {
      if (entry.isDirectory) dirs.push(path.join(root, entry.name));
    }
    return dirs.sort();
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return [];
    throw error;
  }
}
